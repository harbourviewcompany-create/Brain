/** Durable objective control records. All mutations use the existing storage CAS.
 * This authority controls leases, not executive event publication. Do not enable
 * execution until both are fenced by a single transactional commit boundary.
 */
import {historicalDigest} from "./historical-memory";
import {validateCapabilityPlan,type PlanRequest} from "./investigation-planner";
import type {ExecutiveStorage} from "./executive-ledger";
type Status="queued"|"running"|"paused"|"cancelled"|"completed";
type Lease={worker:string;fence:number;expiresAt:number};
export type ObjectiveRecord={format:"brain-objective-v1";id:string;rootDigest:string;request:PlanRequest;revision:number;status:Status;lease:Lease|null;updatedAt:number;completion:string|null};
export type Action={kind:"claim";worker:string;durationMs:number}|{kind:"renew";worker:string;fence:number;durationMs:number}|{kind:"pause"|"cancel"|"resume"}|{kind:"complete";worker:string;fence:number;receiptDigest:string};
const hex=/^[a-f0-9]{64}$/;
const workerId=/^[a-zA-Z0-9_-]{1,80}$/;
function time(n:number){if(!Number.isSafeInteger(n)||n<0)throw Error("objective_clock_invalid");}
export function transitionObjective(record:ObjectiveRecord,expectedRevision:number,action:Action,now:number):ObjectiveRecord{
 time(now);
 if(now<record.updatedAt)throw Error("objective_clock_rollback");
 if(action.kind==="complete"&&record.status==="completed"&&record.completion===action.receiptDigest)return record;
 if(record.revision!==expectedRevision||record.revision>=Number.MAX_SAFE_INTEGER)throw Error("objective_revision_conflict");
 if(record.status==="cancelled"||record.status==="completed")throw Error("objective_terminal");
 const next:ObjectiveRecord={...record,revision:record.revision+1,updatedAt:now,lease:null};
 switch(action.kind){
 case "claim":
  if(record.status!=="queued"&&!(record.status==="running"&&record.lease&&record.lease.expiresAt<=now))throw Error("objective_not_claimable");
  if(!workerId.test(action.worker)||!Number.isSafeInteger(action.durationMs)||action.durationMs<1000||action.durationMs>300000||!Number.isSafeInteger(now+action.durationMs))throw Error("objective_lease_invalid");
  return {...next,status:"running",lease:{worker:action.worker,fence:next.revision,expiresAt:now+action.durationMs}};
 case "renew":
  if(record.status!=="running"||!record.lease||record.lease.worker!==action.worker||record.lease.fence!==action.fence||record.lease.expiresAt<=now)throw Error("objective_renewal_fenced");
  if(!Number.isSafeInteger(action.durationMs)||action.durationMs<1000||action.durationMs>300000||!Number.isSafeInteger(now+action.durationMs)||now+action.durationMs<=record.lease.expiresAt)throw Error("objective_lease_invalid");
  return {...next,status:"running",lease:{worker:action.worker,fence:next.revision,expiresAt:now+action.durationMs}};
 case "pause":
  if(record.status!=="running"&&record.status!=="queued")throw Error("objective_not_pausable");
  return {...next,status:"paused"};
 case "resume":
  if(record.status!=="paused")throw Error("objective_not_resumable");
  return {...next,status:"queued"};
 case "cancel":return {...next,status:"cancelled"};
 case "complete":
  if(record.status!=="running"||!record.lease||record.lease.worker!==action.worker||record.lease.fence!==action.fence||record.lease.expiresAt<=now||!hex.test(action.receiptDigest))throw Error("objective_completion_fenced");
  return {...next,status:"completed",completion:action.receiptDigest};
 }
}
export function objectiveAuthority(storage:ExecutiveStorage,rootDigest:string,prefix:string){
 if(!hex.test(rootDigest))throw Error("objective_root_invalid");
 const path=(id:string)=>{if(!hex.test(id))throw Error("objective_id_invalid");return prefix+"/objectives-v1/"+id+".json";};
 async function read(id:string){
  const saved=await storage.read(path(id));if(!saved)return null;
  const r=saved.value as ObjectiveRecord;
  if(!r||r.format!=="brain-objective-v1"||r.id!==id||r.rootDigest!==rootDigest||!Number.isSafeInteger(r.revision)||r.revision<0||!["queued","running","paused","cancelled","completed"].includes(r.status))throw Error("objective_record_invalid");
  time(r.updatedAt);validateCapabilityPlan(1,r.request);
  if((r.status==="running")!==!!r.lease||(r.status==="completed")!==!!r.completion||r.completion&&!hex.test(r.completion))throw Error("objective_record_invalid");
  if(r.lease&&(!workerId.test(r.lease.worker)||r.lease.fence!==r.revision||!Number.isSafeInteger(r.lease.expiresAt)||r.lease.expiresAt<=r.updatedAt))throw Error("objective_record_invalid");
  return {record:r,etag:saved.etag};
 }
 async function admit(request:PlanRequest,key:string,now:number){
  time(now);if(!hex.test(key))throw Error("objective_admission_key_invalid");
  const plan=validateCapabilityPlan(1,request).plan;
  const id=historicalDigest({rootDigest,key});
  const candidate:ObjectiveRecord={format:"brain-objective-v1",id,rootDigest,request:plan.request,revision:0,status:"queued",lease:null,updatedAt:now,completion:null};
  try{await storage.create(path(id),candidate);}catch{/* reconcile existing admission */}
  const actual=await read(id);
  if(!actual||historicalDigest(actual.record.request)!==historicalDigest(candidate.request))throw Error("objective_admission_conflict");
  return actual.record;
 }
 async function apply(id:string,revision:number,action:Action,now:number){
  const current=await read(id);if(!current)throw Error("objective_missing");
  const candidate=transitionObjective(current.record,revision,action,now);
  if(candidate===current.record)return candidate;
  try{await storage.publish(path(id),candidate,current.etag);}catch{/* reconcile exact committed bytes */}
  const actual=await read(id);
  if(!actual||historicalDigest(actual.record)!==historicalDigest(candidate))throw Error("objective_commit_unconfirmed");
  return actual.record;
 }
 return {read,admit,apply};
}
