import { operationIdentity } from "./executive-transactions";
import {createTaskHistoryCursor,readTaskHistoryCursor} from "./task-history-cursor";
import { put } from "@vercel/blob";
import { executiveStage } from "./cognitive-recovery";
import {classifyCommandPlan,commandTaskReceipt,type PlanRequest} from "./investigation-planner";
import { readJournal, rootContext, readOperatorCommandBatch, readContinuation } from "./continuation-store";
import { MAX_JOURNAL_BYTES } from "./cognitive-continuation";
import { executiveLedger, type ExecutiveStorage } from "./executive-ledger";
import { acquireObservations } from "./executive-acquisition";
import { prepareMemoryContext, anchoredKeys, executiveMode, executiveActivationReadiness, type Objective, type Trigger } from "./executive-model";
import { takeCommandBatch } from "./executive-command";
import { historicalSelection, historicalDigest } from "./historical-memory";
import { buildUnifiedMemory } from "./unified-memory";
export { executiveMode, executiveActivationReadiness } from "./executive-model";
import {anchoredCognitiveExecution,resolveAnchoredClaim,type CheckpointPort,type CapturePort} from "./anchored-cognitive-execution";
import {privateInvestigationStorage,privateInvestigationCaptures} from "./investigation-blob-storage";
import {remoteCheckpointPort} from "./checkpoint-transport";
function encoded(value:unknown) {
  const body=JSON.stringify(value);
  if(Buffer.byteLength(body)>MAX_JOURNAL_BYTES)throw Error("executive_object_size");
  return body;
}
const storage:ExecutiveStorage={
  read:readJournal,
  async create(path,value){await put(path,encoded(value),{access:"private",addRandomSuffix:false,allowOverwrite:false,contentType:"application/json"});},
  async publish(path,value,etag){await put(path,encoded(value),{access:"private",addRandomSuffix:false,contentType:"application/json",
    ...(etag?{allowOverwrite:true,ifMatch:etag}:{allowOverwrite:false})});}
};
async function ledger() {
  const {rootDigest}=await rootContext();
  return executiveLedger(storage,rootDigest,`sovereign/continuations/v1/${rootDigest}/executive-v1`);
}
export async function readExecutive() {
  const {state,latest}=await (await ledger()).read();
  return {state,latest,verification_scope:"head_and_immediate_predecessor",continuous_daemon:false};
}
export async function executeExecutive(trigger:Trigger,objective?:Objective,planRequest?:PlanRequest,operationId?:string) {
  if(executiveMode()!=="legacy")throw Error("legacy_executive_disabled");
  const {root,rootDigest,selection}=await executiveStage("checkpoint",async()=>{
    const {root,rootDigest}=await rootContext();
    const selection=historicalSelection(process.env);
    if(!selection||selection.rawSha256!==rootDigest)throw Error("memory_root_selection_changed");
    return {root,rootDigest,selection};
  });
  const authority=executiveLedger(storage,rootDigest,`sovereign/continuations/v1/${rootDigest}/executive-v1`);
  // Deploy the compatible reader first; new event publication requires explicit activation.
  const configuredProtocol=process.env.BRAIN_COMMAND_TASK_PROTOCOL;
  if(configuredProtocol!==undefined&&configuredProtocol!==""&&configuredProtocol!=="2")throw Error("command_protocol_configuration_invalid");
  const commandProtocol=configuredProtocol==="2"?2 as const:undefined;
  const transactionProtocol=process.env.BRAIN_EXECUTIVE_TRANSACTION_PROTOCOL;
  if(transactionProtocol!==undefined&&transactionProtocol!==""&&transactionProtocol!=="1")throw Error("executive_transaction_protocol_invalid");
  if(operationId!==undefined)operationIdentity(operationId);
  if(operationId!==undefined&&transactionProtocol!=="1")throw Error("executive_transaction_protocol_disabled");
  const loadCommands=async (after:number)=>takeCommandBatch(after,await readOperatorCommandBatch(after),commandProtocol===2?classifyCommandPlan:undefined);
  const prepareMemory:NonNullable<Parameters<typeof authority.run>[5]>=async (history,before)=>prepareMemoryContext(buildUnifiedMemory(root,selection.sha256,history),before,history.headDigest,true);
  if(transactionProtocol==="1"){
    if(trigger==="operator"&&!operationId)throw Error("executive_operation_identity_required");
    const request={trigger,...(objective?{objective}:{}),...(planRequest?{planRequest}:{}),workspaceProtocol:1 as const,planProtocol:1 as const,...(commandProtocol?{commandProtocol}:{})};
    const acquisition={protocol:1 as const,mode:"read_only_repeatable" as const,acquire:async (objective:Objective)=>{const startedAt=new Date().toISOString();const observations=await acquireObservations(objective);return {startedAt,completedAt:new Date().toISOString(),observations};}};
    const clock=()=>new Date().toISOString(),collaborators={loadCommands,prepareMemory};
    const result=trigger==="scheduled"&&!operationId?await authority.scheduled(request,acquisition,clock,collaborators)
      :await authority.transact(operationId!,request,acquisition,clock,collaborators);
    return {status:result.status,state:result.state,latest:result.latest,...(result.receipt?{receipt:result.receipt,event:result.event}:{}),verification_scope:"head_rooted_transaction_index",continuous_daemon:false};
  }
  const {status,state,latest}=await authority.run(trigger,acquireObservations,()=>new Date().toISOString(),objective,loadCommands,prepareMemory,1,planRequest,1,commandProtocol);
  return {status,state,latest,verification_scope:"head_and_immediate_predecessor",continuous_daemon:false};
}

export async function auditLatestExecutiveMemory(){
  const {root,rootDigest}=await rootContext();
  const selection=historicalSelection(process.env);
  if(!selection||selection.rawSha256!==rootDigest)throw Error("memory_root_selection_changed");
  const authority=executiveLedger(storage,rootDigest,`sovereign/continuations/v1/${rootDigest}/executive-v1`);
  return authority.auditLatestMemory(async (history,before,extended)=>prepareMemoryContext(buildUnifiedMemory(root,selection.sha256,history),before,history.headDigest,extended));
}

/** Read only from the canonical verified executive chain, never from an orphan. */
export async function readCommandTask(commandId:string,token:string|null=null){
  // The existing private storage credential is mandatory for this ledger;
  // derive a domain-separated signing key, never expose or reuse the raw token.
  const secret=process.env.BLOB_READ_WRITE_TOKEN?.trim();
  if(token!==null&&!secret)throw Error("task_history_cursor_unavailable");
  const cursor=token!==null?readTaskHistoryCursor(token,commandId,secret!):null;
  const authority=await ledger();
  const history=cursor?await authority.historyPage(cursor.nextDigest,cursor.nextSequence,cursor.rootDigest,16):await authority.history(16);
  const headSequence=cursor?.headSequence??history.headSequence;
  const headDigest=cursor?.headDigest??history.headDigest;
  const nextCursor=secret&&headDigest&&history.nextDigest?createTaskHistoryCursor({
    commandId,rootDigest:history.rootDigest,headSequence,headDigest,nextDigest:history.nextDigest,
    nextSequence:history.headSequence-history.events.length
  },secret,Date.now(),cursor?.expires):null;
  return {...commandTaskReceipt(history.events,commandId,!cursor&&history.complete),headSequence,
    pageSequence:history.headSequence,scanReachedGenesis:history.complete,nextCursor,
    pagingAvailable:!!secret,verificationScope:cursor?"verified_pinned_ancestor_page":history.verificationScope,independentRollbackAnchor:false as const};
}

/** Historical discovery is read-only and authenticated by the route. Absence
 * means absent from this observed index, not proof against rollback. */
export async function readExecutiveTransaction(operationId:string){
  operationIdentity(operationId);
  return {transaction:await (await ledger()).transaction(operationId),verification_scope:"head_rooted_transaction_index",independentRollbackAnchor:false};
}

export async function auditExecutive(anchor?:{sequence:number;digest:string},limit=16) {
  return (await ledger()).audit(anchor,limit);
}

/** Read both authorities without mutating either. The raw checkpoint digest
 * selects the ledger; the separately configured canonical digest validates
 * the historical payload. */
export async function readUnifiedMemory(){
  const {root,rootDigest}=await rootContext();
  const selection=historicalSelection(process.env);
  if(!selection||selection.rawSha256!==rootDigest)throw Error("memory_root_selection_changed");
  const history=await executiveLedger(storage,rootDigest,`sovereign/continuations/v1/${rootDigest}/executive-v1`).history(8);
  return buildUnifiedMemory(root,selection.sha256,history);
}

// The integrated path is available to a trusted server-side orchestrator only.
// Existing executive-v1 memory, planning and scheduler behavior remain unchanged until cutover.
export async function anchoredExecutiveContext(config:{
  frozenLegacyHead:string;checkpointPublicKeyPem:string;checkpoints:CheckpointPort;captures?:CapturePort;
}){
  const {root,rootDigest}=await rootContext();
  const liveLegacy=await readContinuation();
  const count=config.frozenLegacyHead===rootDigest?0:liveLegacy.cycles.findIndex(c=>c.digest===config.frozenLegacyHead)+1;
  if(count===0&&config.frozenLegacyHead!==rootDigest)throw Error("anchored_executive_frozen_legacy_missing");
  const legacy={...liveLegacy,cycles:liveLegacy.cycles.slice(0,count)};
  const token=process.env.BLOB_READ_WRITE_TOKEN?.trim();
  if(!token)throw Error("anchored_executive_storage_unconfigured");
  return anchoredCognitiveExecution(privateInvestigationStorage(token),config.captures??privateInvestigationCaptures(token,rootDigest,config.frozenLegacyHead),config.checkpoints,
    config.checkpointPublicKeyPem,root,rootDigest,legacy,config.frozenLegacyHead);
}

/** Direct server-side executive entrypoint with a separately hosted anchor. */
export async function executeAnchoredExecutive(config:{frozenLegacyHead:string;checkpointPublicKeyPem:string;
  checkpointEndpoint:string;checkpointCredential:string},authority:Parameters<Awaited<ReturnType<typeof anchoredExecutiveContext>>["run"]>[0],
  trust:Parameters<Awaited<ReturnType<typeof anchoredExecutiveContext>>["run"]>[1],
  acquire:Parameters<Awaited<ReturnType<typeof anchoredExecutiveContext>>["run"]>[2],requestedTaskId?:string){
  const context=await anchoredExecutiveContext({...config,checkpoints:remoteCheckpointPort(config.checkpointEndpoint,config.checkpointCredential)});
  return context.run(authority,{...trust,now:new Date().toISOString()},acquire,requestedTaskId);
}

/** One explicit production execution selector. Missing/invalid anchored configuration
 * never falls back to the legacy writer. The default preserves current operation
 * until the operator completes and verifies the cutover.
 */
async function configuredAnchoredContext(preflight=false){
  if((!preflight&&executiveMode()!=="anchored")||process.env.VERCEL_ENV!=="production")throw Error("anchored_execution_not_enabled");
  if(!executiveActivationReadiness().configured)throw Error("anchored_configuration_incomplete");
  const env=(key:typeof anchoredKeys[number])=>process.env[key]!.trim();
  const legacyHead=env("BRAIN_ANCHORED_LEGACY_HEAD"),authorityHead=env("BRAIN_ANCHORED_AUTHORITY_HEAD");
  if(!/^[a-f0-9]{64}$/.test(legacyHead)||!/^[a-f0-9]{64}$/.test(authorityHead))throw Error("anchored_digest_invalid");
  const {root,rootDigest}=await rootContext();
  const authority:unknown=JSON.parse(env("BRAIN_ANCHORED_AUTHORITY_HISTORY"));
  const trust={authority:{rootDigest,headDigest:authorityHead,governancePublicKeyPem:env("BRAIN_ANCHORED_GOVERNANCE_PUBLIC_KEY")},
    witnessPublicKeyPem:env("BRAIN_ANCHORED_WITNESS_PUBLIC_KEY"),now:new Date().toISOString()};
  const context=await anchoredExecutiveContext({frozenLegacyHead:legacyHead,
    checkpointPublicKeyPem:env("BRAIN_ANCHORED_CHECKPOINT_PUBLIC_KEY"),
    checkpoints:remoteCheckpointPort(env("BRAIN_ANCHORED_CHECKPOINT_ENDPOINT"),env("BRAIN_ANCHORED_CHECKPOINT_CREDENTIAL"))});
  const endpoint=new URL(env("BRAIN_ANCHORED_ACQUISITION_ENDPOINT"));
  if(endpoint.protocol!=="https:"||endpoint.username||endpoint.password||endpoint.hash||endpoint.search)throw Error("anchored_acquisition_endpoint_invalid");
  return {authority,trust,context,endpoint,root,credential:env("BRAIN_ANCHORED_ACQUISITION_CREDENTIAL")};
}
type AnchoredContext=Awaited<ReturnType<typeof configuredAnchoredContext>>;
type Acquisition=Parameters<AnchoredContext["context"]["run"]>[2];
function remoteAcquisition(c:AnchoredContext):Acquisition{
  return async (task,learningContext)=>{
    // An opening is only planning, not evidence or a completed learning event.
    if(task.status==="queued")return {action:{taskId:task.id,kind:"open",at:new Date().toISOString(),
      requestDigest:historicalDigest({schema:"brain-open-investigation-v1",id:task.investigationId}),receiptDigest:null},bundle:null,artifacts:[]};
    const claim=resolveAnchoredClaim(c.root.beliefs,task.beliefId);
    // Send only the selected claim to the explicitly configured private acquisition service.
    const request=JSON.stringify({task,claim,learning:learningContext.learning.slice(-8),beliefAssessments:learningContext.beliefAssessments.filter(b=>b.beliefId===task.beliefId)});
    if(Buffer.byteLength(request)>262144)throw Error("anchored_acquisition_request_limit");
    const response=await fetch(c.endpoint,{method:"POST",headers:{"content-type":"application/json","authorization":"Bearer "+c.credential},
      body:request,redirect:"error",cache:"no-store",signal:AbortSignal.timeout(10000)});
    if(!response.ok||!response.body)throw Error("anchored_acquisition_unavailable");
    const reader=response.body.getReader(),chunks:Uint8Array[]=[];let size=0;
    try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;
      if(size>1048576){await reader.cancel();throw Error("anchored_acquisition_response_limit");}chunks.push(value);}}
    finally{reader.releaseLock();}
    const raw:unknown=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks)));
    const record=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==="object"&&!Array.isArray(v);
    const hex=(v:unknown):v is string=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
    if(!record(raw)||!record(raw.action)||!record(raw.bundle)||!Array.isArray(raw.artifacts)||raw.artifacts.length>32)
      throw Error("anchored_acquisition_invalid");
    const a=raw.action;
    if(Object.keys(a).sort().join("|")!=="at|kind|receiptDigest|requestDigest|taskId"||
      a.taskId!==task.id||(a.kind!=="record_review"&&a.kind!=="reopen")||!hex(a.requestDigest)||!hex(a.receiptDigest)||
      a.receiptDigest!==historicalDigest(raw.bundle)||typeof a.at!=="string"||!Number.isFinite(Date.parse(a.at))||new Date(a.at).toISOString()!==a.at)
      throw Error("anchored_acquisition_action_invalid");
    const artifacts=raw.artifacts.map((item:unknown)=>{
      if(!record(item)||!hex(item.digest)||typeof item.base64!=="string"||item.base64.length>349528)
        throw Error("anchored_acquisition_artifact_invalid");
      const bytes=Buffer.from(item.base64,"base64");
      if(bytes.toString("base64")!==item.base64)throw Error("anchored_acquisition_artifact_invalid");
      return {digest:item.digest,bytes};
    });
    // The integrated admission boundary independently checks the complete
    // signed bundle, every receipt, artifact digest, and task/round binding.
    const action:Awaited<ReturnType<Acquisition>>["action"]={taskId:task.id,kind:a.kind,at:a.at,requestDigest:a.requestDigest,receiptDigest:a.receiptDigest};
    const bundle=raw.bundle as unknown as NonNullable<Awaited<ReturnType<Acquisition>>["bundle"]>;
    return {action,bundle,artifacts};
  };
}
function anchoredView(value:Awaited<ReturnType<AnchoredContext["context"]["state"]>>,status:string){
  return {mode:"anchored" as const,status,sequence:value.saved.head.sequence,anchored_sequence:value.anchor.sequence,
    checkpoint_pending:value.checkpointPending,reviewed:value.learning.filter(l=>l.status==="reviewed_evidence").length,
    tasks:value.tasks.map(t=>({id:t.id,kind:t.kind,beliefId:t.beliefId,status:t.status,round:t.round})),
    assessments:value.beliefAssessments,continuous_daemon:false,calibrated_confidence:false};
}
export async function readConfiguredExecutive(){
  if(executiveMode()==="legacy")return {...await readExecutive(),mode:"legacy" as const};
  const c=await configuredAnchoredContext();
  return anchoredView(await c.context.state(c.authority,c.trust),"verified_state");
}
export async function executeConfiguredExecutive(trigger:Trigger,objective?:Objective,taskId?:string,operationId?:string){
  if(executiveMode()==="legacy"){
    if(taskId)throw Error("legacy_task_unsupported");
    return {...await executeExecutive(trigger,objective,undefined,operationId),mode:"legacy" as const};
  }
  if(operationId!==undefined)throw Error("anchored_legacy_operation_unsupported");
  if(objective!==undefined)throw Error("anchored_legacy_objective_unsupported");
  const c=await configuredAnchoredContext();
  const before=await c.context.state(c.authority,c.trust);
  if(before.checkpointPending)return anchoredView(await c.context.advance(c.authority,c.trust),"checkpoint_reconciled");
  const result=await c.context.run(c.authority,c.trust,remoteAcquisition(c),taskId);
  return anchoredView(await c.context.state(c.authority,c.trust),result.status);
}

/** Authenticated, metadata-only readiness. Does not acquire or publish anything. */
export async function readExecutiveActivation(){
  const readiness=executiveActivationReadiness();
  const protocol=process.env.BRAIN_EXECUTIVE_TRANSACTION_PROTOCOL;
  if(protocol!==undefined&&protocol!==""&&protocol!=="1")throw Error("executive_transaction_protocol_invalid");
  const result={...readiness,transaction_protocol:protocol==="1"?1:0,historical_root_verified:false,independent_checkpoint_verified:false,
    committed_sequence:null as number|null,anchored_sequence:null as number|null};
  if(process.env.VERCEL_ENV!=="production")return result;
  try{await rootContext();result.historical_root_verified=true;}catch{return result;}
  if(!readiness.configured)return result;
  try{
    const c=await configuredAnchoredContext(true);
    const state=await c.context.state(c.authority,c.trust);
    result.independent_checkpoint_verified=true;
    result.committed_sequence=state.saved.head.sequence;result.anchored_sequence=state.anchor.sequence;
  }catch{/* report unavailable, never infer provider success */}
  return result;
}
