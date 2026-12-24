/** Isolated unified commit candidate. Never use alongside the legacy writer.
 * One CAS head binds the objective index and verified executive event.
 * Immutable event objects written before publication are not authoritative.
 */
import {historicalDigest} from "./historical-memory";
import {transitionObjective,type ObjectiveRecord,type Action} from "./objective-authority";
import {validateCapabilityPlan,nextCheck,type PlanRequest} from "./investigation-planner";
import {initialExecutive,buildExecutiveEvent,verifyExecutiveEvent,verifyExecutiveLink,type ExecutiveEvent,type Objective,type Observation,type MemoryContext,type ExecutiveState} from "./executive-model";
import type {ExecutiveStorage} from "./executive-ledger";
type Head={format:"brain-unified-head-v1";rootDigest:string;revision:number;eventDigest:string|null;objectives:ObjectiveRecord[]};
const hex=/^[a-f0-9]{64}$/;
const MAX_OBJECTIVES=64;
export function unifiedObjectiveAuthority(storage:ExecutiveStorage,rootDigest:string,prefix:string){
 if(!hex.test(rootDigest))throw Error("unified_root_invalid");
 const headPath=prefix+"/unified-v1/head.json";
 const eventPath=(digest:string)=>prefix+"/unified-v1/events/"+digest+".json";
 async function event(digest:string){
  if(!hex.test(digest))throw Error("unified_digest_invalid");
  const saved=await storage.read(eventPath(digest));if(!saved)throw Error("unified_event_missing");
  const verified=verifyExecutiveEvent(saved.value,rootDigest);
  if(verified.digest!==digest)throw Error("unified_event_address");
  return verified;
 }
 async function read(){
  const saved=await storage.read(headPath);
  const head:Head=saved?saved.value as Head:{format:"brain-unified-head-v1",rootDigest,revision:0,eventDigest:null,objectives:[]};
  if(!head||head.format!=="brain-unified-head-v1"||head.rootDigest!==rootDigest||!Number.isSafeInteger(head.revision)||head.revision<0||!Array.isArray(head.objectives)||head.objectives.length>MAX_OBJECTIVES||new Set(head.objectives.map(o=>o?.id)).size!==head.objectives.length)throw Error("unified_head_invalid");
  for(const o of head.objectives){
   if(!o||o.rootDigest!==rootDigest||typeof o.id!=="string"||!hex.test(o.id)||o.format!=="brain-objective-v1"||
    !Number.isSafeInteger(o.revision)||o.revision<0||!Number.isSafeInteger(o.updatedAt)||o.updatedAt<0||
    !["queued","running","paused","cancelled","completed"].includes(o.status))throw Error("unified_objective_invalid");
   if(o.status==="running"){
    const l=o.lease;
    if(!l||typeof l.worker!=="string"||! /^[a-zA-Z0-9_-]{1,80}$/.test(l.worker)||l.fence!==o.revision||!Number.isSafeInteger(l.expiresAt)||l.expiresAt<=o.updatedAt)throw Error("unified_lease_invalid");
   }else if(o.lease!==null)throw Error("unified_lease_invalid");
   if(o.status==="completed"){
    if(typeof o.completion!=="string"||!hex.test(o.completion))throw Error("unified_completion_invalid");
   }else if(o.completion!==null)throw Error("unified_completion_invalid");
   validateCapabilityPlan(1,o.request);
  }
  if(head.eventDigest!==null&&(typeof head.eventDigest!=="string"||!hex.test(head.eventDigest)))throw Error("unified_head_digest_invalid");
  const latest=head.eventDigest?await event(head.eventDigest):null;
  if(latest)verifyExecutiveLink(latest,latest.previousDigest?await event(latest.previousDigest):null);
  return {head,latest,etag:saved?.etag??null};
 }
 async function publish(current:Awaited<ReturnType<typeof read>>,next:Head){
  if(!Number.isSafeInteger(next.revision)||next.revision!==current.head.revision+1)throw Error("unified_revision_invalid");
  try{await storage.publish(headPath,next,current.etag);}catch{/* reconcile lost acknowledgement */}
  const actual=await read();
  if(historicalDigest(actual.head)!==historicalDigest(next))throw Error("unified_commit_unconfirmed");
  return actual.head;
 }
 async function admit(request:PlanRequest,key:string,now:number){
  if(!hex.test(key)||!Number.isSafeInteger(now)||now<0)throw Error("unified_admission_invalid");
  const plan=validateCapabilityPlan(1,request).plan;
  const current=await read(),id=historicalDigest({rootDigest,key});
  const existing=current.head.objectives.find(o=>o.id===id);
  if(existing){if(historicalDigest(existing.request)!==historicalDigest(plan.request))throw Error("unified_admission_conflict");return existing;}
  if(current.head.objectives.length>=MAX_OBJECTIVES)throw Error("unified_index_full");
  const record:ObjectiveRecord={format:"brain-objective-v1",id,rootDigest,request:plan.request,revision:0,status:"queued",lease:null,updatedAt:now,completion:null};
  await publish(current,{...current.head,revision:current.head.revision+1,objectives:[...current.head.objectives,record]});
  return record;
 }
 async function apply(id:string,revision:number,action:Exclude<Action,{kind:"complete"}>,now:number){
  if((action as Action).kind==="complete")throw Error("unified_completion_requires_event");
  const current=await read(),record=current.head.objectives.find(o=>o.id===id);
  if(!record)throw Error("unified_objective_missing");
  const next=transitionObjective(record,revision,action,now);
  await publish(current,{...current.head,revision:current.head.revision+1,objectives:current.head.objectives.map(o=>o.id===id?next:o)});
  return next;
 }
 async function discover(now:number){
  if(!Number.isSafeInteger(now)||now<0)throw Error("unified_clock_invalid");
  const {head}=await read();
  return head.objectives.filter(o=>o.status==="queued"||(o.status==="running"&&o.lease&&o.lease.expiresAt<=now)).sort((a,b)=>a.updatedAt-b.updatedAt||a.id.localeCompare(b.id));
 }
 async function commitProgress(id:string,revision:number,worker:string,fence:number,candidate:ExecutiveEvent,now:number){
  const current=await read(),record=current.head.objectives.find(o=>o.id===id);
  if(!record)throw Error("unified_objective_missing");
  const verified=verifyExecutiveEvent(candidate,rootDigest);
  if(record.status==="completed"&&record.completion===verified.digest)return record;
  verifyExecutiveLink(verified,current.latest);
  if(historicalDigest(verified.before)!==historicalDigest(current.latest?.after??initialExecutive(rootDigest)))throw Error("unified_event_predecessor");
  const plan=verified.after.objectivePlans?.[id];
  if(verified.objectiveBinding!==id)throw Error("unified_objective_binding");
  if(!plan||plan.commandId!==id||historicalDigest(plan.request)!==historicalDigest(record.request)||!verified.learningResult)throw Error("unified_progress_evidence");
  if(record.revision!==revision||record.status!=="running"||!record.lease||record.lease.worker!==worker||record.lease.fence!==fence||record.lease.expiresAt<=now||!Number.isSafeInteger(now)||now<record.updatedAt)throw Error("unified_progress_fenced");
  if(plan.status==="resolved"&&(!plan.conclusion||!plan.request.checks.every(c=>plan.results[c.id]?.evidenceIds.length===2)))throw Error("unified_completion_evidence");
  const next=plan.status==="resolved"?transitionObjective(record,revision,{kind:"complete",worker,fence,receiptDigest:verified.digest},now):transitionObjective(record,revision,{kind:"pause"},now);
  // Release the lease after each committed step. Active investigations can be
  // resumed explicitly; blocked investigations remain paused for review.
  if(plan.status==="active")next.status="queued";
  try{await storage.create(eventPath(verified.digest),verified);}catch{/* reconcile immutable bytes */}
  const persisted=await event(verified.digest);
  verifyExecutiveLink(persisted,current.latest);
  await publish(current,{...current.head,revision:current.head.revision+1,eventDigest:persisted.digest,objectives:current.head.objectives.map(o=>o.id===id?next:o)});
  return next;
 }
 /** One bounded step, using the same verified predecessor for acquisition and
  * event construction. A changed head or expired lease rejects publication.
  * Independent plans share a serialized authoritative event publication.
  */
 async function runStep(id:string,revision:number,worker:string,fence:number,
  acquire:(objective:Objective)=>Promise<Observation[]>,
  prepare:(before:ExecutiveState,latest:ExecutiveEvent|null)=>Promise<MemoryContext>,
  clock:()=>number){
  const current=await read(),record=current.head.objectives.find(o=>o.id===id);
  const started=clock();
  if(!record||record.revision!==revision||record.status!=="running"||record.lease?.worker!==worker||record.lease.fence!==fence||record.lease.expiresAt<=started||started<record.updatedAt)throw Error("unified_step_fenced");
  const before=current.latest?.after??initialExecutive(rootDigest);
  const active=before.objectivePlans?.[id];
  if(active&&active.status!=="active")throw Error("unified_plan_terminal");
  const plan=active??validateCapabilityPlan(1,record.request).plan;
  const task=nextCheck(plan);if(!task)throw Error("unified_no_eligible_check");
  const context=await prepare(before,current.latest);
  const observations=await acquire(task.objective);
  const finished=clock();
  if(!Number.isSafeInteger(finished)||finished<started||finished>=record.lease.expiresAt)throw Error("unified_step_expired");
  const candidate=buildExecutiveEvent(before,current.latest?.digest??null,"operator",task.objective,new Date(started).toISOString(),new Date(finished).toISOString(),observations,undefined,context,1,active?undefined:record.request,1,current.latest?.commandProtocol,id);
  return commitProgress(id,revision,worker,fence,candidate,clock());
 }
 return {read,admit,apply,discover,commitProgress,runStep};
}
