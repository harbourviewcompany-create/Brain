/** Generic CAS ledger, independently exercisable with an isolated storage adapter. */
import { acquisitionContract, transactionObjects, transactionHex, operationIdentity, normalizeTransactionRequest, requestFingerprint, type TransactionRequest, type TransactionAcquisition, type TransactionBinding, type TransactionReceipt } from "./executive-transactions";
import { historicalDigest } from "./historical-memory";
import { executiveStage } from "./cognitive-recovery";
import {createPlan,nextCheck,classifyCommandPlan,type PlanRequest} from "./investigation-planner";
import type { HistoryWindow } from "./unified-memory";
import { planCommandBatch, type CommandReference } from "./executive-command";
import { SOURCES, isObjective, buildExecutiveEvent, canRun, initialExecutive, selectInvestigation, selectMemoryInvestigation, validateMemoryContext, verifyExecutiveEvent, verifyExecutiveLink, type ExecutiveEvent, type Objective, type Observation, type Trigger, type MemoryContext, type ExecutiveState } from "./executive-model";
export type ExecutiveStorage={read:(path:string)=>Promise<{value:unknown;etag:string}|null>;create:(path:string,value:unknown)=>Promise<void>;publish:(path:string,value:unknown,etag:string|null)=>Promise<void>};
type LedgerRead={state:ExecutiveState;latest:ExecutiveEvent|null;etag:string|null;transactions?:{index:string|null;pending:string|null}};
type Admission={format:"brain-executive-admission-v1";rootDigest:string;operationId:string;requestFingerprint:string;request:TransactionRequest;previousDigest:string|null;sequence:number;startedAt:string;objective:Objective;batch:CommandReference[];memory:MemoryContext|null;acquisitionMode:TransactionAcquisition["mode"]};
const hex=/^[a-f0-9]{64}$/;
export function executiveLedger(storage:ExecutiveStorage,rootDigest:string,prefix:string) {
  const headPath=prefix+"/head.json";
  const objects=transactionObjects(storage,prefix,rootDigest);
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
    const raw=h.value as {format?:unknown;rootDigest?:unknown;digest?:unknown;sequence?:unknown;index?:unknown;pending?:unknown};
    if(!raw||raw.rootDigest!==rootDigest)throw Error("executive_head_invalid");
    if(raw.format!==undefined){
      if(raw.format!=="brain-executive-head-v2"||(raw.index!==null&&!transactionHex(raw.index))||(raw.pending!==null&&!transactionHex(raw.pending)))throw Error("executive_head_invalid");
      const latest=raw.digest===null?null:typeof raw.digest==="string"?await linked(raw.digest):null;
      const state=latest?.after??initialExecutive(rootDigest);
      const normalized={format:raw.format,rootDigest,digest:latest?.digest??null,sequence:state.sequence,index:raw.index,pending:raw.pending};
      if(historicalDigest(raw)!==historicalDigest(normalized))throw Error("executive_head_invalid");
      return {state,latest,etag:h.etag,transactions:{index:raw.index as string|null,pending:raw.pending as string|null}};
    }
    if(typeof raw.digest!=="string")throw Error("executive_head_invalid");
    const latest=await linked(raw.digest);
    if(historicalDigest(raw)!==historicalDigest({rootDigest,digest:latest.digest,sequence:latest.after.sequence}))throw Error("executive_head_invalid");
    return {state:latest.after,latest,etag:h.etag};
  }
  function pointer(current:LedgerRead,digest:string|null,sequence:number,transactions=current.transactions){
    return transactions?{format:"brain-executive-head-v2",rootDigest,digest,sequence,...transactions}:{rootDigest,digest,sequence};
  }
  async function loadAdmission(digest:string){
    const a=await objects.load("admissions",digest) as Admission;
    if(!a||a.format!=="brain-executive-admission-v1"||a.rootDigest!==rootDigest||!isObjective(a.objective)||!Array.isArray(a.batch)||
      !Number.isSafeInteger(a.sequence)||a.sequence<1||(a.previousDigest!==null&&!transactionHex(a.previousDigest))||
      !["read_only_repeatable","provider_idempotency"].includes(a.acquisitionMode)||
      requestFingerprint(rootDigest,a.request)!==a.requestFingerprint||
      Object.keys(a).sort().join("|")!=="acquisitionMode|batch|format|memory|objective|operationId|previousDigest|request|requestFingerprint|rootDigest|sequence|startedAt")throw Error("executive_transaction_admission_invalid");
    operationIdentity(a.operationId);return a;
  }
  function verifyEvidence(value:unknown,binding:TransactionBinding){
    const v=value as {format:string;binding:TransactionBinding;observations:Observation[];startedAt:string;completedAt:string;digest:string};
    if(!v||v.format!=="brain-executive-acquisition-v1"||historicalDigest(v.binding)!==historicalDigest(binding)||
      v.digest!==historicalDigest({format:v.format,binding:v.binding,observations:v.observations,startedAt:v.startedAt,completedAt:v.completedAt})||
      Object.keys(v).sort().join("|")!=="binding|completedAt|digest|format|observations|startedAt")throw Error("executive_transaction_evidence_invalid");
    return v;
  }
  async function receiptAt(current:LedgerRead,operationId:string,fingerprint?:string){
    const receipt=await objects.lookup(current.transactions?.index??null,operationId);
    if(!receipt)return null;
    if(fingerprint!==undefined&&receipt.requestFingerprint!==fingerprint)throw Error("executive_transaction_identity_conflict");
    if(receipt.sequence>current.state.sequence)throw Error("executive_transaction_receipt_ahead");
    const result=await linked(receipt.eventDigest);
    if(result.after.sequence!==receipt.sequence||historicalDigest(result.transaction)!==historicalDigest({operationId,requestFingerprint:receipt.requestFingerprint,admissionDigest:receipt.admissionDigest}))throw Error("executive_transaction_receipt_mismatch");
    const binding={operationId,requestFingerprint:receipt.requestFingerprint,admissionDigest:receipt.admissionDigest};
    const a=await loadAdmission(receipt.admissionDigest);
    if(a.operationId!==operationId||a.requestFingerprint!==receipt.requestFingerprint||a.sequence!==receipt.sequence)throw Error("executive_transaction_admission_mismatch");
    const evidence=verifyEvidence((await storage.read(`${prefix}/acquisitions/${receipt.admissionDigest}.json`))?.value,binding);
    if(evidence.startedAt<a.startedAt)throw Error("executive_transaction_evidence_before_admission");
    const rebuilt=buildExecutiveEvent(result.before,a.previousDigest,a.request.trigger,a.objective,evidence.startedAt,evidence.completedAt,evidence.observations,
      a.batch.length?a.batch:undefined,a.memory??undefined,a.request.workspaceProtocol,a.request.planRequest,a.request.planProtocol,a.request.commandProtocol,undefined,binding);
    if(rebuilt.digest!==result.digest)throw Error("executive_transaction_recovery_mismatch");
    return {receipt,event:result};
  }
  async function transaction(operationId:string){
    operationIdentity(operationId);return receiptAt(await read(),operationId);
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
  async function executeRun(trigger:Trigger,acquire:(objective:Objective)=>Promise<Observation[]>,clock:()=>string,requested?:Objective,loadCommands?:(after:number)=>Promise<CommandReference[]>,prepareMemory?:(history:HistoryWindow,state:ExecutiveState)=>Promise<MemoryContext>,workspaceProtocol?:1,planRequest?:PlanRequest,planProtocol?:1,commandProtocol?:2,transactionRun?:{operationId:string;request:TransactionRequest;acquisition:TransactionAcquisition}):Promise<LedgerRead & {status:"committed"|"committed_reconciled"|"already_attempted";receipt?:TransactionReceipt;event?:ExecutiveEvent}> {
    if(commandProtocol!==undefined&&(commandProtocol!==2||planProtocol!==1))throw Error("command_protocol_invalid");
    let current=await executiveStage("executive_read",read);
    const fingerprint=transactionRun?requestFingerprint(rootDigest,transactionRun.request):null;
    if(transactionRun){
      const saved=await receiptAt(current,transactionRun.operationId,fingerprint!);
      if(saved)return {status:"committed_reconciled" as const,...current,...saved};
    }
    if(current.transactions?.pending&&!transactionRun)throw Error("executive_transaction_in_progress");
    let admission:Admission|null=null,binding:TransactionBinding|undefined;
    if(transactionRun&&current.transactions?.pending){
      admission=await loadAdmission(current.transactions.pending);
      const a=admission;
      if(a.previousDigest!==(current.latest?.digest??null)||a.sequence!==current.state.sequence+1||
        a.operationId!==transactionRun.operationId||a.requestFingerprint!==fingerprint||a.acquisitionMode!==transactionRun.acquisition.mode)throw Error("executive_transaction_admission_conflict");
      binding={operationId:a.operationId,requestFingerprint:a.requestFingerprint,admissionDigest:current.transactions.pending};
    }
    if(current.latest?.commandProtocol===2&&commandProtocol!==2)throw Error("command_protocol_downgrade");
    const startedAt=admission?.startedAt??clock();
    if(!canRun(current.state,trigger,startedAt))return {status:"already_attempted" as const,...current};
    const {batch,plan,task}=admission?{batch:admission.batch,plan:{objective:admission.objective},task:null}:await executiveStage("command_scan",async()=>{
      if(planRequest&&current.state.investigationPlan?.status==="active")throw Error("plan_already_active");
      const task=nextCheck(planRequest?createPlan(planRequest):current.state.investigationPlan);
      if(task&&requested&&requested!==task.objective)throw Error("plan_task_mismatch");
      const batch=!task&&!requested&&loadCommands?structuredClone(await loadCommands(current.state.commandCursor??0)):[];
      return {batch,plan:planCommandBatch(current.state.commandCursor??0,batch,commandProtocol===2?classifyCommandPlan:undefined),task};
    });
    const {memory,objective}=admission?{memory:admission.memory??undefined,objective:admission.objective}:await executiveStage("memory_context",async()=>{
      const memory=prepareMemory?validateMemoryContext(await prepareMemory(structuredClone(await historyFrom(current,8)),structuredClone(current.state)),current.state,current.latest?.digest??null):undefined;
      return {memory,objective:task?.objective??requested??plan.objective??(memory?selectMemoryInvestigation(current.state,memory):selectInvestigation(current.state))};
    });
    // Validate the frozen transition before reserving the head or invoking a
    // provider. Synthetic unavailable observations are discarded, never saved.
    if(transactionRun)buildExecutiveEvent(current.state,current.latest?.digest??null,trigger,objective,startedAt,startedAt,
      SOURCES[objective].map(source=>({source,observedAt:startedAt,raw:null,failure:"unavailable" as const})),batch.length?batch:undefined,memory,workspaceProtocol,planRequest,planProtocol,commandProtocol);
    if(transactionRun&&!admission){
      admission={format:"brain-executive-admission-v1",rootDigest,operationId:transactionRun.operationId,requestFingerprint:fingerprint!,request:transactionRun.request,
        previousDigest:current.latest?.digest??null,sequence:current.state.sequence+1,startedAt,objective,batch,memory:memory??null,acquisitionMode:transactionRun.acquisition.mode};
      const admissionDigest=await objects.save("admissions",admission);
      const next={index:current.transactions?.index??null,pending:admissionDigest};
      try{await storage.publish(headPath,pointer(current,current.latest?.digest??null,current.state.sequence,next),current.etag);}catch{/* Admission must be confirmed before acquisition. */}
      const actual=await read();
      const saved=await receiptAt(actual,transactionRun.operationId,fingerprint!);
      if(saved)return {status:"committed_reconciled" as const,...actual,...saved};
      if(actual.transactions?.pending!==admissionDigest)throw Error("executive_transaction_admission_unconfirmed");
      current=actual;
      binding={operationId:transactionRun.operationId,requestFingerprint:fingerprint!,admissionDigest};
    }
    // Build from the exact immutable admission, not live caller/collaborator
    // references that may change during an awaited storage operation.
    const frozen=binding?await loadAdmission(binding.admissionDigest):null;
    const build=(observations:Observation[],completedAt:string,evidenceStartedAt=startedAt)=>frozen
      ?buildExecutiveEvent(current.state,frozen.previousDigest,frozen.request.trigger,frozen.objective,evidenceStartedAt,completedAt,observations,
        frozen.batch.length?frozen.batch:undefined,frozen.memory??undefined,frozen.request.workspaceProtocol,frozen.request.planRequest,frozen.request.planProtocol,frozen.request.commandProtocol,undefined,binding)
      :buildExecutiveEvent(current.state,current.latest?.digest??null,trigger,objective,evidenceStartedAt,completedAt,observations,batch.length?batch:undefined,memory,workspaceProtocol,planRequest,planProtocol,commandProtocol);
    const legacyObservations=!binding?await executiveStage("evidence_acquisition",()=>acquire(objective)):null;
    const candidate=await executiveStage(binding?"evidence_acquisition":"event_construction",async()=>{
      if(!binding||!transactionRun)return build(legacyObservations!,clock());
      // Stable admission address is a write-once evidence slot. Concurrent
      // retries may repeat only declared safe reads/provider-idempotent work.
      const evidencePath=`${prefix}/acquisitions/${binding.admissionDigest}.json`;
      let saved=await storage.read(evidencePath);
      if(!saved){
        const frame=structuredClone(await transactionRun.acquisition.acquire(objective,{...binding,startedAt}));
        if(!frame||Object.keys(frame).sort().join("|")!=="completedAt|observations|startedAt"||frame.startedAt<startedAt||frame.completedAt>clock())throw Error("executive_transaction_acquisition_frame_invalid");
        build(frame.observations,frame.completedAt,frame.startedAt);
        const body={format:"brain-executive-acquisition-v1",binding,...frame};
        try{await storage.create(evidencePath,{...body,digest:historicalDigest(body)});}catch{/* Freeze the winning exact evidence, never refresh it. */}
        saved=await storage.read(evidencePath);
      }
      const value=verifyEvidence(saved?.value,binding);
      if(value.startedAt<startedAt)throw Error("executive_transaction_evidence_before_admission");
      return build(value.observations,value.completedAt,value.startedAt);
    });
    // Immutable event first, conditional pointer second. An unreferenced event
    // is an orphan, not a committed cognitive update.
    const verified=await executiveStage("immutable_event",async()=>{
      try{await storage.create(path(candidate.digest),candidate);}catch{/* reconcile exact bytes */}
      const saved=await event(candidate.digest);
      verifyExecutiveLink(saved,current.latest);
      return saved;
    });
    const receipt:TransactionReceipt|undefined=binding?{format:"brain-executive-receipt-v1",rootDigest,...binding,eventDigest:verified.digest,sequence:verified.after.sequence}:undefined;
    const index=receipt?await objects.insert(current.transactions?.index??null,receipt):null;
    const committedPointer=pointer(current,verified.digest,verified.after.sequence,receipt?{index,pending:null}:current.transactions);
    const completed=async(actual:LedgerRead,status:"committed"|"committed_reconciled")=>{
      if(transactionRun){
        const saved=await receiptAt(actual,transactionRun.operationId,fingerprint!);
        if(!saved||saved.event.digest!==verified.digest)throw Error("executive_transaction_commit_unconfirmed");
        return {status,...actual,...saved};
      }
      if(!await confirms(actual,candidate))throw Error("executive_readback_unconfirmed");
      return {status,...actual};
    };
    const reconciled=await executiveStage("head_publication",async()=>{
      try{await storage.publish(headPath,committedPointer,current.etag);}
      catch {
        const actual=await read();
        if(transactionRun)return completed(actual,"committed_reconciled");
        if(await confirms(actual,candidate))return completed(actual,"committed_reconciled");
        // A competing commit is not an acknowledgement of this candidate.
        if(!canRun(actual.state,trigger,startedAt))throw Error("executive_concurrent_attempt_unconfirmed");
        throw Error("executive_commit_unconfirmed_retry");
      }
      return null;
    });
    if(reconciled)return reconciled;
    return executiveStage("commit_readback",async()=>{
      const actual=await read();
      return completed(actual,"committed");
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
  async function transact(operationId:string,request:TransactionRequest,acquisition:TransactionAcquisition,clock:()=>string,
    collaborators?:{loadCommands?:(after:number)=>Promise<CommandReference[]>;prepareMemory?:(history:HistoryWindow,state:ExecutiveState)=>Promise<MemoryContext>}){
    operationIdentity(operationId);
    const normalized=normalizeTransactionRequest(request);
    const safeAcquisition=acquisitionContract(acquisition);
    const callbacks={loadCommands:collaborators?.loadCommands,prepareMemory:collaborators?.prepareMemory};
    return executeRun(normalized.trigger,()=>{throw Error("executive_acquisition_contract_required");},clock,normalized.objective,callbacks.loadCommands,callbacks.prepareMemory,
      normalized.workspaceProtocol,normalized.planRequest,normalized.planProtocol,normalized.commandProtocol,{operationId,request:normalized,acquisition:safeAcquisition});
  }
  /** Trusted scheduled dispatcher: recover its existing reservation before
   * considering a new UTC-day identity. Never take over operator work. */
  async function scheduled(request:TransactionRequest,acquisition:TransactionAcquisition,clock:()=>string,
    collaborators?:Parameters<typeof transact>[4]){
    const normalized=normalizeTransactionRequest(request),safeAcquisition=acquisitionContract(acquisition);
    const callbacks={loadCommands:collaborators?.loadCommands,prepareMemory:collaborators?.prepareMemory};
    if(normalized.trigger!=="scheduled")throw Error("executive_scheduled_request_invalid");
    const current=await read();
    if(current.transactions?.pending){
      const a=await loadAdmission(current.transactions.pending);
      if(a.request.trigger!=="scheduled")throw Error("executive_transaction_in_progress");
      return transact(a.operationId,a.request,safeAcquisition,clock,callbacks);
    }
    const at=clock();canRun(current.state,"scheduled",at);
    let first=true;
    return transact(`scheduled:${at.slice(0,10)}`,normalized,safeAcquisition,()=>{if(first){first=false;return at;}return clock();},callbacks);
  }
  // Keep the legacy public seam separate from private transaction execution.
  const run=(trigger:Trigger,acquire:(objective:Objective)=>Promise<Observation[]>,clock:()=>string,requested?:Objective,
    loadCommands?:(after:number)=>Promise<CommandReference[]>,prepareMemory?:(history:HistoryWindow,state:ExecutiveState)=>Promise<MemoryContext>,
    workspaceProtocol?:1,planRequest?:PlanRequest,planProtocol?:1,commandProtocol?:2)=>
    executeRun(trigger,acquire,clock,requested,loadCommands,prepareMemory,workspaceProtocol,planRequest,planProtocol,commandProtocol);
  return {read,run,transact,scheduled,transaction,linked,audit,history,historyPage,auditLatestMemory};
}
