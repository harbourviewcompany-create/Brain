import { put } from "@vercel/blob";
import { executiveStage } from "./cognitive-recovery";
import type {PlanRequest} from "./investigation-planner";
import { readJournal, rootContext, readOperatorCommandBatch } from "./continuation-store";
import { MAX_JOURNAL_BYTES } from "./cognitive-continuation";
import { executiveLedger, type ExecutiveStorage } from "./executive-ledger";
import { acquireObservations } from "./executive-acquisition";
import { prepareMemoryContext, type Objective, type Trigger } from "./executive-model";
import { takeCommandBatch } from "./executive-command";
import { historicalSelection } from "./historical-memory";
import { buildUnifiedMemory } from "./unified-memory";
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
export async function executeExecutive(trigger:Trigger,objective?:Objective,planRequest?:PlanRequest) {
  const {root,rootDigest,selection}=await executiveStage("checkpoint",async()=>{
    const {root,rootDigest}=await rootContext();
    const selection=historicalSelection(process.env);
    if(!selection||selection.rawSha256!==rootDigest)throw Error("memory_root_selection_changed");
    return {root,rootDigest,selection};
  });
  const authority=executiveLedger(storage,rootDigest,`sovereign/continuations/v1/${rootDigest}/executive-v1`);
  const {status,state,latest}=await authority.run(trigger,acquireObservations,()=>new Date().toISOString(),objective,
    async after=>takeCommandBatch(after,await readOperatorCommandBatch(after)),
    async (history,before)=>prepareMemoryContext(buildUnifiedMemory(root,selection.sha256,history),before,history.headDigest,true),1,planRequest,1);
  return {status,state,latest,verification_scope:"head_and_immediate_predecessor",continuous_daemon:false};
}

export async function auditLatestExecutiveMemory(){
  const {root,rootDigest}=await rootContext();
  const selection=historicalSelection(process.env);
  if(!selection||selection.rawSha256!==rootDigest)throw Error("memory_root_selection_changed");
  const authority=executiveLedger(storage,rootDigest,`sovereign/continuations/v1/${rootDigest}/executive-v1`);
  return authority.auditLatestMemory(async (history,before,extended)=>prepareMemoryContext(buildUnifiedMemory(root,selection.sha256,history),before,history.headDigest,extended));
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
