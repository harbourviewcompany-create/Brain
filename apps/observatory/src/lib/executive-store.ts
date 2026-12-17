import { put } from "@vercel/blob";
import { readJournal, rootContext, readOperatorCommandBatch, readContinuation } from "./continuation-store";
import { MAX_JOURNAL_BYTES } from "./cognitive-continuation";
import { executiveLedger, type ExecutiveStorage } from "./executive-ledger";
import { acquireObservations } from "./executive-acquisition";
import type { Objective, Trigger } from "./executive-model";
import { takeCommandBatch } from "./executive-command";
import {anchoredCognitiveExecution,type CheckpointPort,type CapturePort} from "./anchored-cognitive-execution";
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
export async function executeExecutive(trigger:Trigger,objective?:Objective) {
  const {status,state,latest}=await (await ledger()).run(trigger,acquireObservations,()=>new Date().toISOString(),objective,async after=>takeCommandBatch(after,await readOperatorCommandBatch(after)));
  return {status,state,latest,verification_scope:"head_and_immediate_predecessor",continuous_daemon:false};
}

export async function auditExecutive(anchor?:{sequence:number;digest:string},limit=16) {
  return (await ledger()).audit(anchor,limit);
}

// The integrated path is available to a trusted server-side orchestrator only.
// Existing executive-v1 endpoints and schedules remain unchanged until cutover.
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
