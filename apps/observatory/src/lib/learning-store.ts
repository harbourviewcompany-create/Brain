/** Private, conditional, replay-verified learning publication. */
import {get,put} from "@vercel/blob";
import {historicalSelection,historicalCheckpointPath,historicalDigest} from "./historical-memory";
import {loadHistoricalSnapshot} from "./sovereign-persist";
import {readContinuation,continuationEnabled} from "./continuation-store";
import {emptyLearningJournal,appendLearning,replayLearning,isReviewAuthority,isHistoricalAuthorityEpoch,type LearningInput,type LearningReview,type LearningJournal} from "./transactional-learning";
import {isSourceAuthority} from "./epistemic-integrity";
const MAX_BYTES=1048576;
type EncodedInput={review:LearningReview;captures:{observation:unknown;artifactBase64:string}[]};
type Envelope={schema:"brain-learning-envelope-v1";journal:LearningJournal;inputs:EncodedInput[]};
function decode(value:unknown):LearningInput{
  if(!value||typeof value!=="object")throw Error("invalid_learning_input");
  const input=value as EncodedInput;
  if(!input.review||!Array.isArray(input.captures)||input.captures.length>32)throw Error("invalid_learning_input");
  let total=0;
  const captures=input.captures.map(c=>{
    if(!c||typeof c.artifactBase64!=="string"||c.artifactBase64.length>349528||!/^[A-Za-z0-9+/]*={0,2}$/.test(c.artifactBase64))throw Error("invalid_learning_artifact");
    const artifact=Buffer.from(c.artifactBase64,"base64");
    if(!artifact.length||artifact.toString("base64")!==c.artifactBase64)throw Error("invalid_learning_artifact");
    total+=artifact.length;if(total>MAX_BYTES)throw Error("learning_capture_limit");
    return {observation:c.observation,artifact};
  });
  return {review:input.review,captures};
}
function authorities(){
  if(process.env.BRAIN_LEARNING_MODE!=="enabled"||!continuationEnabled())throw Error("learning_not_enabled");
  const sources:unknown=JSON.parse(process.env.BRAIN_LEARNING_SOURCE_AUTHORITIES??"[]");
  const reviewers:unknown=JSON.parse(process.env.BRAIN_LEARNING_REVIEW_AUTHORITIES??"[]");
  if(!Array.isArray(sources)||!Array.isArray(reviewers)||!sources.length||!reviewers.length||sources.length>32||reviewers.length>8)throw Error("learning_authority_unconfigured");
  if(!sources.every(isSourceAuthority)||!reviewers.every(isReviewAuthority))throw Error("learning_authority_invalid");
  const raw=process.env.BRAIN_LEARNING_HISTORICAL_AUTHORITY_EPOCHS??"[]";
  if(raw.length>131072)throw Error("learning_historical_authority_invalid");
  let historicalEpochs:unknown;
  try{historicalEpochs=JSON.parse(raw);}catch{throw Error("learning_historical_authority_invalid");}
  if(!Array.isArray(historicalEpochs)||historicalEpochs.length>16||!historicalEpochs.every(isHistoricalAuthorityEpoch))
    throw Error("learning_historical_authority_invalid");
  return {sources,reviewers,historicalEpochs};
}
async function read(path:string):Promise<{value:unknown;etag:string}|null>{
  const response=await get(path,{access:"private",useCache:false});
  if(!response)return null;
  if(response.statusCode!==200||!response.stream||!response.blob.etag)throw Error("learning_read_failed");
  const reader=response.stream.getReader();let size=0;const chunks:Uint8Array[]=[];
  try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>MAX_BYTES){await reader.cancel();throw Error("learning_size_limit");}chunks.push(value);}}finally{reader.releaseLock();}
  return {value:JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks))),etag:response.blob.etag};
}
async function context(now:string){
  const {sources,reviewers,historicalEpochs}=authorities(),selection=historicalSelection(process.env);
  if(!selection||!historicalCheckpointPath(selection)||!selection.rawSha256)throw Error("learning_root_unselected");
  const root=await loadHistoricalSnapshot(selection);
  if(!root)throw Error("learning_root_unverified");
  const rootDigest=selection.rawSha256,continuation=await readContinuation();
  const path=`sovereign/learning/v1/${rootDigest}/journal.json`;
  const existing=await read(path);
  const envelope:Envelope=existing?existing.value as Envelope:{schema:"brain-learning-envelope-v1",journal:emptyLearningJournal(rootDigest),inputs:[]};
  function verifyEnvelope(candidate:Envelope):Envelope{
    if(!candidate||candidate.schema!=="brain-learning-envelope-v1"||!Array.isArray(candidate.inputs)||candidate.inputs.length>128)throw Error("learning_envelope_invalid");
    const journal=replayLearning(candidate.journal,root!,rootDigest,continuation,candidate.inputs.map(decode),sources,reviewers,now,historicalEpochs);
    const reconstructed:Envelope={schema:"brain-learning-envelope-v1",journal,inputs:candidate.inputs};
    if(historicalDigest(reconstructed)!==historicalDigest(candidate))throw Error("learning_envelope_mismatch");
    return reconstructed;
  }
  return {root,rootDigest,continuation,path,existing,envelope:verifyEnvelope(envelope),sources,reviewers,verifyEnvelope};
}
export async function readLearning(now=new Date().toISOString()){
  const c=await context(now);return c.envelope.journal;
}
export async function publishLearning(input:unknown,now=new Date().toISOString()){
  const c=await context(now),decoded=decode(input);
  const encoded:EncodedInput={review:decoded.review,captures:decoded.captures.map(x=>({observation:x.observation,artifactBase64:Buffer.from(x.artifact).toString("base64")}))};
  const previousIndex=c.envelope.inputs.findIndex(x=>historicalDigest(x)===historicalDigest(encoded));
  if(previousIndex>=0)return {status:"already_committed",event:c.envelope.journal.events[previousIndex]};
  const event=appendLearning(c.root,c.rootDigest,c.continuation,c.envelope.journal,decoded,c.sources,c.reviewers,now);
  const next:Envelope={schema:"brain-learning-envelope-v1",journal:{...c.envelope.journal,events:[...c.envelope.journal.events,event]},inputs:[...c.envelope.inputs,encoded]};
  const body=JSON.stringify(next);if(Buffer.byteLength(body)>MAX_BYTES)throw Error("learning_capacity_reached");
  // One conditional object commit includes review, raw captures and derived state.
  try{await put(c.path,body,{access:"private",addRandomSuffix:false,contentType:"application/json",...(c.existing?{allowOverwrite:true,ifMatch:c.existing.etag}:{allowOverwrite:false})});}
  catch{
    const seen=await read(c.path);if(!seen)throw Error("learning_commit_unconfirmed");
    const verified=c.verifyEnvelope(seen.value as Envelope);
    if(verified.journal.events.some(e=>e.digest===event.digest))return {status:"committed_reconciled",event};
    throw Error("learning_commit_conflict_or_unconfirmed");
  }
  const seen=await read(c.path);if(!seen)throw Error("learning_readback_unavailable");
  const verified=c.verifyEnvelope(seen.value as Envelope);
  if(historicalDigest(verified.journal.events.slice(0,next.journal.events.length))!==historicalDigest(next.journal.events))throw Error("learning_readback_mismatch");
  return {status:"committed",event};
}
