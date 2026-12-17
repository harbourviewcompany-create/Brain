import { put } from "@vercel/blob";
import { readJournal, rootContext, readOperatorCommandBatch } from "./continuation-store";
import { MAX_JOURNAL_BYTES } from "./cognitive-continuation";
import { executiveLedger, type ExecutiveStorage } from "./executive-ledger";
import { acquireObservations } from "./executive-acquisition";
import type { Objective, Trigger } from "./executive-model";
import { takeCommandBatch } from "./executive-command";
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
export async function executeExecutive(trigger:Trigger,objective?:Objective) {
  const {status,state,latest}=await (await ledger()).run(trigger,acquireObservations,()=>new Date().toISOString(),objective,async after=>takeCommandBatch(after,await readOperatorCommandBatch(after)));
  return {status,state,latest,verification_scope:"head_and_immediate_predecessor",continuous_daemon:false};
}

export async function auditExecutive(anchor?:{sequence:number;digest:string},limit=16) {
  return (await ledger()).audit(anchor,limit);
}
