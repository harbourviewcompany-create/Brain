import type { ExecutiveStorage } from "./executive-ledger";
import { historicalDigest } from "./historical-memory";
import { summarizeExperience, preferredStrategy, type Experience } from "./task-experience";

type Receipt = Readonly<{experience:Experience; executionDigest:string; reviewDigest:string}>;
type State = {rootDigest:string; receipts:Receipt[]};
const hex=/^[a-f0-9]{64}$/;
const MAX_RECEIPTS=128;
/** Reviewer verification must authenticate evidence and bind both digests to the outcome.
 * This adapter is not itself an identity provider. No automatic pruning or root mutation. */
export function taskExperienceLedger(storage:ExecutiveStorage,rootDigest:string,verify:(receipt:Receipt)=>Promise<boolean>){
  if(!hex.test(rootDigest))throw Error("experience_root_invalid");
  const prefix="sovereign/continuations/v1/"+rootDigest+"/task-experience-v1";
  const headPath=prefix+"/head.json";
  const objectPath=(digest:string)=>prefix+"/states/"+digest+".json";
  async function read(){
    const head=await storage.read(headPath);
    if(!head)return {state:{rootDigest,receipts:[]} as State,etag:null,digest:null};
    const h=head.value as {rootDigest:string;digest:string};
    if(!h||h.rootDigest!==rootDigest||!hex.test(h.digest))throw Error("experience_head_invalid");
    const obj=await storage.read(objectPath(h.digest));
    if(!obj||historicalDigest(obj.value)!==h.digest)throw Error("experience_state_integrity");
    const state=obj.value as State;
    if(state.rootDigest!==rootDigest||!Array.isArray(state.receipts)||state.receipts.length>MAX_RECEIPTS)throw Error("experience_state_invalid");
    const ids=new Set<string>();
    for(const receipt of state.receipts){
      const e=receipt.experience;
      if(!hex.test(receipt.executionDigest)||!hex.test(receipt.reviewDigest)||ids.has(e.taskId)||!await verify(receipt))throw Error("experience_receipt_invalid");
      summarizeExperience([e],e.skill,e.benchmark);ids.add(e.taskId);
    }
    return {state,etag:head.etag,digest:h.digest};
  }
  async function append(receipt:Receipt){
    const current=await read();
    const e=receipt.experience;
    summarizeExperience([e],e.skill,e.benchmark);
    if(!hex.test(receipt.executionDigest)||!hex.test(receipt.reviewDigest)||!await verify(receipt))throw Error("experience_receipt_invalid");
    const prior=current.state.receipts.find(r=>r.experience.taskId===e.taskId);
    if(prior){if(historicalDigest(prior)!==historicalDigest(receipt))throw Error("experience_task_conflict");return current;}
    if(current.state.receipts.length>=MAX_RECEIPTS)throw Error("experience_capacity_requires_archival");
    const state:State={rootDigest,receipts:[...current.state.receipts,receipt]};
    const digest=historicalDigest(state);
    try{await storage.create(objectPath(digest),state);}catch{/* reconcile immutable object */}
    const saved=await storage.read(objectPath(digest));
    if(!saved||historicalDigest(saved.value)!==digest)throw Error("experience_write_unconfirmed");
    try{await storage.publish(headPath,{rootDigest,digest},current.etag);}catch{/* reconcile committed receipt */}
    const actual=await read();
    if(!actual.state.receipts.some(r=>historicalDigest(r)===historicalDigest(receipt)))throw Error("experience_commit_retry");
    return actual;
  }
  async function select(skill:string,benchmark:string){
    const current=await read();
    return {strategy:preferredStrategy(current.state.receipts.map(r=>r.experience),skill,benchmark),digest:current.digest,independentRollbackAnchor:false as const};
  }
  return {read,append,select};
}
