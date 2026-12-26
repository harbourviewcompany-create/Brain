/** Generic CAS ledger, independently exercisable with an isolated storage adapter. */
import { historicalDigest } from "./historical-memory";
import { executiveStage } from "./cognitive-recovery";
import {createPlan,nextCheck,classifyCommandPlan,type PlanRequest} from "./investigation-planner";
import type { HistoryWindow } from "./unified-memory";
import { planCommandBatch, type CommandReference } from "./executive-command";
import { buildExecutiveEvent, canRun, initialExecutive, selectInvestigation, selectMemoryInvestigation, validateMemoryContext, verifyExecutiveEvent, verifyExecutiveLink, type ExecutiveEvent, type Objective, type Observation, type Trigger, type MemoryContext, type ExecutiveState } from "./executive-model";
export type ExecutiveStorage={read:(path:string)=>Promise<{value:unknown;etag:string}|null>;create:(path:string,value:unknown)=>Promise<void>;publish:(path:string,value:unknown,etag:string|null)=>Promise<void>};
type LedgerRead={state:ExecutiveState;latest:ExecutiveEvent|null;etag:string|null};
const hex=/^[a-f0-9]{64}$/;
export function executiveLedger(storage:ExecutiveStorage,rootDigest:string,prefix:string) {
  const headPath=prefix+"/head.json";
  const path=(digest:string)=>prefix+"/events/"+digest+".json";
  async function event(digest:string) {
    if(!hex.test(digest))throw Error("executive_digest_invalid");
    const saved=await storage.read(path(digest));
    if(!saved)throw Error("executive_event_missing");
    const e=verifyExecutiveEvent(saved.value,rootDigest);
    if(e.digest!==digest)throw Error("executive_address_mismatch");
    return e;
  }
  async function linked(digest:string) {
    const e=await event(digest);
    const prior=e.previousDigest?await event(e.previousDigest):null;
    verifyExecutiveLink(e,prior);
    return e;
  }
  async function read():Promise<LedgerRead> {
    const h=await storage.read(headPath);
    if(!h)return {state:initialExecutive(rootDigest),latest:null,etag:null};
    const raw=h.value as {rootDigest?:unknown;digest?:unknown;sequence?:unknown};
    if(!raw||raw.rootDigest!==rootDigest||typeof raw.digest!=="string")throw Error("executive_head_invalid");
    const latest=await linked(raw.digest);
    if(historicalDigest(raw)!==historicalDigest({rootDigest,digest:latest.digest,sequence:latest.after.sequence}))throw Error("executive_head_invalid");
    return {state:latest.after,latest,etag:h.etag};
  }
  /** Confirm a candidate only through the observed committed chain, never an orphan. */
  async function confirms(current:LedgerRead,candidate:ExecutiveEvent):Promise<boolean> {
    let cursor=current.latest;
    for(let count=0;cursor&&count<128;count++){
      if(cursor.after.sequence===candidate.after.sequence)return cursor.digest===candidate.digest;
      if(cursor.after.sequence<candidate.after.sequence)return false;
      const prior=cursor.previousDigest?await event(cursor.previousDigest):null;
      verifyExecutiveLink(cursor,prior);
      if(prior&&prior.after.sequence!==cursor.after.sequence-1)throw Error("executive_ack_sequence_gap");
      cursor=prior;
    }
    if(cursor)throw Error("executive_ack_verification_budget");
    return false;
  }
  async function run(trigger:Trigger,acquire:(objective:Objective)=>Promise<Observation[]>,clock:()=>string,requested?:Objective,loadCommands?:(after:number)=>Promise<CommandReference[]>,prepareMemory?:(history:HistoryWindow,state:ExecutiveState)=>Promise<MemoryContext>,workspaceProtocol?:1,planRequest?:PlanRequest,planProtocol?:1,commandProtocol?:2) {
    if(commandProtocol!==undefined&&(commandProtocol!==2||planProtocol!==1))throw Error("command_protocol_invalid");
    const current=await executiveStage("executive_read",read);
    if(current.latest?.commandProtocol===2&&commandProtocol!==2)throw Error("command_protocol_downgrade");
    const startedAt=clock();
    if(!canRun(current.state,trigger,startedAt))return {status:"already_attempted" as const,...current};
    const {batch,plan,task}=await executiveStage("command_scan",async()=>{
      if(planRequest&&current.state.investigationPlan?.status==="active")throw Error("plan_already_active");
      const task=nextCheck(planRequest?createPlan(planRequest):current.state.investigationPlan);
      if(task&&requested&&requested!==task.objective)throw Error("plan_task_mismatch");
      const batch=!task&&!requested&&loadCommands?await loadCommands(current.state.commandCursor??0):[];
      return {batch,plan:planCommandBatch(current.state.commandCursor??0,batch,commandProtocol===2?classifyCommandPlan:undefined),task};
    });
    const {memory,objective}=await executiveStage("memory_context",async()=>{
      const memory=prepareMemory?validateMemoryContext(await prepareMemory(await historyFrom(current,8),current.state),current.state,current.latest?.digest??null):undefined;
      return {memory,objective:task?.objective??requested??plan.objective??(memory?selectMemoryInvestigation(current.state,memory):selectInvestigation(current.state))};
    });
    const observations=await executiveStage("evidence_acquisition",()=>acquire(objective));
    const candidate=await executiveStage("event_construction",()=>buildExecutiveEvent(current.state,current.latest?.digest??null,trigger,objective,startedAt,clock(),observations,batch.length?batch:undefined,memory,workspaceProtocol,planRequest,planProtocol,commandProtocol));
    // Immutable event first, conditional pointer second. An unreferenced event
    // is an orphan, not a committed cognitive update.
    const verified=await executiveStage("immutable_event",async()=>{
      try{await storage.create(path(candidate.digest),candidate);}catch{/* reconcile exact bytes */}
      const saved=await event(candidate.digest);
      verifyExecutiveLink(saved,current.latest);
      return saved;
    });
    const reconciled=await executiveStage("head_publication",async()=>{
      try{await storage.publish(headPath,{rootDigest,digest:verified.digest,sequence:verified.after.sequence},current.etag);}
      catch {
        const actual=await read();
        if(await confirms(actual,candidate))return {status:"committed_reconciled" as const,...actual};
        // A competing commit is not an acknowledgement of this candidate.
        if(!canRun(actual.state,trigger,startedAt))throw Error("executive_concurrent_attempt_unconfirmed");
        throw Error("executive_commit_unconfirmed_retry");
      }
      return null;
    });
    if(reconciled)return reconciled;
    return executiveStage("commit_readback",async()=>{
      const actual=await read();
      if(!await confirms(actual,candidate))throw Error("executive_readback_unconfirmed");
      return {status:"committed" as const,...actual};
    });
  }
  /**
   * Verify ancestry from the current head to genesis or an independently
   * retained expected checkpoint. The optional anchor MUST come from outside
   * this ledger; without it, a valid older head cannot be detected as rollback.
   * The request budget is deliberately bounded; no partial audit is a full pass.
   */
  async function audit(anchor?:{sequence:number;digest:string},limit=64) {
    if(!Number.isSafeInteger(limit)||limit<1||limit>128)throw Error("executive_audit_limit");
    if(anchor&&(!Number.isSafeInteger(anchor.sequence)||anchor.sequence<1||!hex.test(anchor.digest)))throw Error("executive_anchor_invalid");
    const current=await read();
    const observedHead=current.latest?.digest??null;
    const headSequence=current.state.sequence;
    const report=(status:"verified_genesis"|"verified_anchor"|"partial"|"anchor_mismatch"|"anchor_ahead",verified:number,nextDigest:string|null)=>({
      status,rootDigest,observedHead,headSequence,verified,nextDigest,anchor:anchor??null,
      independent_anchor_supplied:!!anchor
    });
    if(anchor&&headSequence<anchor.sequence)return report("anchor_ahead",0,observedHead);
    if(!current.latest)return report("verified_genesis",0,null);
    let cursor:ExecutiveEvent=current.latest;
    for(let count=1;count<=limit;count++){
      if(anchor&&cursor.after.sequence===anchor.sequence){
        return report(cursor.digest===anchor.digest?"verified_anchor":"anchor_mismatch",count,null);
      }
      if(!cursor.previousDigest){
        verifyExecutiveLink(cursor,null);
        return report(anchor?"anchor_mismatch":"verified_genesis",count,null);
      }
      const prior=await event(cursor.previousDigest);
      verifyExecutiveLink(cursor,prior);
      if(prior.after.sequence!==cursor.after.sequence-1)throw Error("executive_audit_sequence_gap");
      if(count===limit)return report("partial",count,prior.digest);
      cursor=prior;
    }
    throw Error("executive_audit_unreachable");
  }
  /** Pin the observed committed head; never include orphan objects or silently
   * represent a bounded suffix as the complete ledger. */
  async function historyFrom(current:LedgerRead,limit:number):Promise<HistoryWindow> {
    if(!Number.isSafeInteger(limit)||limit<1||limit>32)throw Error("executive_history_limit");
    const events:ExecutiveEvent[]=[];
    let cursor=current.latest;
    while(cursor&&events.length<limit){
      events.push(cursor);
      const prior=cursor.previousDigest?await event(cursor.previousDigest):null;
      verifyExecutiveLink(cursor,prior);
      if(prior&&prior.after.sequence!==cursor.after.sequence-1)throw Error("executive_history_sequence_gap");
      cursor=prior;
    }
    return {rootDigest,headDigest:current.latest?.digest??null,headSequence:current.state.sequence,
      events:events.reverse(),complete:cursor===null,nextDigest:cursor?.digest??null,
      verificationScope:cursor===null?"genesis_to_observed_head" as const:"bounded_verified_suffix" as const,
      independentRollbackAnchor:false as const};
  }
  async function history(limit=16):Promise<HistoryWindow>{return historyFrom(await read(),limit);}
  /** Internal only: caller must authenticate a previously issued ancestry cursor. */
  async function historyPage(digest:string,sequence:number,expectedRoot:string,limit=16):Promise<HistoryWindow>{
    if(expectedRoot!==rootDigest)throw Error("task_history_root_changed");
    const latest=await linked(digest);
    if(latest.after.sequence!==sequence)throw Error("task_history_sequence_mismatch");
    return historyFrom({state:latest.after,latest,etag:null},limit);
  }
  /** Reconstruct the context actually used at the observed head from its
   * predecessor, not from the newer graph. No memory writes or acquisition. */
  async function auditLatestMemory(prepare:(history:HistoryWindow,state:ExecutiveState,extended?:boolean)=>Promise<MemoryContext>){
    const current=await read(),latest=current.latest;
    if(!latest?.memoryContext)return {status:"no_memory_context" as const,headDigest:latest?.digest??null,headSequence:current.state.sequence,independentRollbackAnchor:false as const};
    const prior=latest.previousDigest?await event(latest.previousDigest):null;
    verifyExecutiveLink(latest,prior);
    const previous={state:prior?.after??initialExecutive(rootDigest),latest:prior,etag:null};
    const rebuilt=validateMemoryContext(await prepare(await historyFrom(previous,8),previous.state,latest.memoryContext.format==="brain-memory-context-v2"),previous.state,prior?.digest??null);
    if(historicalDigest(rebuilt)!==historicalDigest(latest.memoryContext))throw Error("executive_memory_context_mismatch");
    return {status:"reconstructed" as const,headDigest:latest.digest,headSequence:current.state.sequence,contextDigest:historicalDigest(rebuilt),
      graphDigest:rebuilt.graphDigest,historyComplete:rebuilt.historyComplete,independentRollbackAnchor:false as const};
  }
  return {read,run,linked,audit,history,historyPage,auditLatestMemory};
}
