/** Connect v2 lifecycle to signed authority receipts and independently witnessed
 * evidence bundles. Pure replay/append contract; no provider or cognition writes.
 * The caller must supply independently trusted authority and witness identities,
 * a trusted clock, and an authenticated durable head before publication.
 */
import {createPublicKey,verify} from "node:crypto";
import {historicalDigest} from "./historical-memory";
import {assessAuthorityReceipt,verifyAuthorityHistory,type AuthorityTrust,type AuthorityReceipt} from "./authority-history";
import {appendInvestigationAction,emptyInvestigationJournal,replayInvestigationJournal,type InvestigationAction} from "./investigation-lifecycle";
import type {SnapshotPayload} from "./sovereign-persist";

type Task=ReturnType<typeof replayInvestigationJournal>["tasks"][number];
type History=ReturnType<typeof verifyAuthorityHistory>;
type Evidence={artifactDigest:string;relation:"supports"|"contradicts"|"inconclusive";receipt:AuthorityReceipt};
type Bundle={schema:"brain-investigation-review-v1";action:Omit<InvestigationAction,"receiptDigest">;
  investigationId:string;priorReviewDigest:string|null;evidence:Evidence[];
  disposition:"supports"|"contradicts"|"inconclusive"|"reopen";reasonDigest:string;
  reviewer:AuthorityReceipt;witness:{observedAt:string;signature:string}};
type Envelope={schema:"brain-integrated-investigations-v1";journal:ReturnType<typeof emptyInvestigationJournal>;bundles:Bundle[]};
type Trust={authority:AuthorityTrust;witnessPublicKeyPem:string;now:string};
const hex=/^[a-f0-9]{64}$/;
const isHex=(v:unknown):v is string=>typeof v==="string"&&hex.test(v);
const iso=(v:unknown):v is string=>typeof v==="string"&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const obj=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==="object"&&!Array.isArray(v);
const keys=(v:unknown,expected:string)=>obj(v)&&Object.keys(v).sort().join("|")===expected.split("|").sort().join("|");
const validRelation=(v:unknown)=>v==="supports"||v==="contradicts"||v==="inconclusive";
const MAX_BUNDLES=512;
export function evidenceSubject(rootDigest:string,task:Pick<Task,"id"|"investigationId">,artifactDigest:string,relation:Evidence["relation"]){
  return historicalDigest({schema:"brain-investigation-evidence-v1",rootDigest,taskId:task.id,investigationId:task.investigationId,artifactDigest,relation});
}
export function reviewSubject(rootDigest:string,bundle:Omit<Bundle,"reviewer"|"witness">){
  return historicalDigest({rootDigest,...bundle});
}
export function witnessMessage(rootDigest:string,bundle:Omit<Bundle,"witness">,observedAt:string){
  return Buffer.from("brain-investigation-witness-v1:"+historicalDigest({rootDigest,bundle,observedAt}),"utf8");
}
function witnessKey(trust:Trust,history:History){
  if(!iso(trust.now)||typeof trust.witnessPublicKeyPem!=="string"||trust.witnessPublicKeyPem.length>4096||
    !trust.witnessPublicKeyPem.startsWith("-----BEGIN PUBLIC KEY-----"))throw Error("witness_untrusted");
  const key=createPublicKey(trust.witnessPublicKeyPem);
  const fp=key.export({type:"spki",format:"der"}).toString("base64");
  if(key.asymmetricKeyType!=="ed25519"||history.entries.some(e=>e.fingerprint===fp)||
    fp===createPublicKey(trust.authority.governancePublicKeyPem).export({type:"spki",format:"der"}).toString("base64"))throw Error("witness_not_independent");
  return key;
}
function validateBundle(input:unknown,action:Readonly<InvestigationAction>,task:Readonly<Task>,history:History,trust:Trust,mode:"replay"|"admission"){
  if(!keys(input,"schema|action|investigationId|priorReviewDigest|evidence|disposition|reasonDigest|reviewer|witness")||!obj(input)||
    input.schema!=="brain-investigation-review-v1"||!keys(input.action,"taskId|kind|at|requestDigest")||
    !keys(input.witness,"observedAt|signature")||!Array.isArray(input.evidence)||input.evidence.length>32||
    !isHex(input.reasonDigest)||input.investigationId!==task.investigationId||input.priorReviewDigest!==task.reviewDigest||
    historicalDigest(input)!==action.receiptDigest)throw Error("review_bundle_invalid");
  const b=input as unknown as Bundle;
  const {receiptDigest,...expectedAction}=action;
  if(historicalDigest(b.action)!==historicalDigest(expectedAction)||!iso(b.witness.observedAt)||
    b.witness.observedAt!==action.at||b.witness.observedAt>trust.now||
    (mode==="admission"&&Date.parse(trust.now)-Date.parse(action.at)>300000))throw Error("review_action_or_clock_mismatch");
  const {witness,...witnessed}=b;
  const signature=witness.signature;
  if(typeof signature!=="string"||!/^[A-Za-z0-9_-]{86}$/.test(signature)||
    Buffer.from(signature,"base64url").toString("base64url")!==signature||
    !verify(null,witnessMessage(history.rootDigest,witnessed,witness.observedAt),witnessKey(trust,history),Buffer.from(signature,"base64url")))
    throw Error("review_witness_invalid");
  const check=(receipt:AuthorityReceipt,role:"source"|"reviewer",subjectDigest:string)=>{
    if(!obj(receipt)||!iso(receipt.issuedAt)||receipt.issuedAt>action.at||
      Date.parse(action.at)-Date.parse(receipt.issuedAt)>300000)throw Error("review_receipt_clock_invalid");
    const result=assessAuthorityReceipt(receipt,history,{role,principalId:receipt.principalId,subjectDigest,now:trust.now,mode});
    if(result.status==="rejected")throw Error("review_authority_rejected");
    const entry=history.entries.find(e=>e.keyId===receipt.keyId);
    if(!entry)throw Error("review_authority_missing");
    return {entry,reappraisal:result.status==="reappraisal_required"};
  };
  const {reviewer,...reviewBody}=witnessed;
  const review=check(reviewer,"reviewer",reviewSubject(history.rootDigest,reviewBody));
  const groups=new Set<string>(),principals=new Set<string>(),artifacts=new Set<string>();
  let reappraisal=review.reappraisal;
  for(const e of b.evidence){
    if(!keys(e,"artifactDigest|relation|receipt")||!isHex(e.artifactDigest)||!validRelation(e.relation))throw Error("review_evidence_invalid");
    const source=check(e.receipt,"source",evidenceSubject(history.rootDigest,task,e.artifactDigest,e.relation));
    if(e.receipt.issuedAt>reviewer.issuedAt||source.entry.principalId===review.entry.principalId||
      source.entry.independenceGroup===review.entry.independenceGroup||groups.has(source.entry.independenceGroup)||
      principals.has(source.entry.principalId)||artifacts.has(e.artifactDigest))throw Error("review_evidence_not_independent");
    groups.add(source.entry.independenceGroup);principals.add(source.entry.principalId);artifacts.add(e.artifactDigest);
    reappraisal||=source.reappraisal;
  }
  if(action.kind==="reopen"){
    if(b.disposition!=="reopen"||b.evidence.length!==0||task.reviewDigest===null)throw Error("review_reopen_invalid");
  }else if(action.kind==="record_review"){
    if(!validRelation(b.disposition)||b.evidence.length<2||
      (b.disposition!=="inconclusive"&&!b.evidence.every(e=>e.relation===b.disposition)))throw Error("review_disposition_invalid");
  }else throw Error("review_action_invalid");
  return {reappraisal,receiptDigest:receiptDigest!,taskId:task.id,investigationId:task.investigationId};
}
export function emptyIntegratedInvestigations(root:SnapshotPayload,rootDigest:string,legacy:unknown):Envelope{
  return {schema:"brain-integrated-investigations-v1",journal:emptyInvestigationJournal(root,rootDigest,legacy),bundles:[]};
}
export function replayIntegratedInvestigations(value:unknown,root:SnapshotPayload,rootDigest:string,legacy:unknown,authority:unknown,trust:Trust){
  if(trust.authority.rootDigest!==rootDigest||!keys(value,"schema|journal|bundles")||!obj(value)||
    value.schema!=="brain-integrated-investigations-v1"||!Array.isArray(value.bundles)||value.bundles.length>MAX_BUNDLES)throw Error("integrated_envelope_invalid");
  const history=verifyAuthorityHistory(authority,trust.authority);
  witnessKey(trust,history);
  const bundles=new Map<string,unknown>();
  for(const bundle of value.bundles){
    const digest=historicalDigest(bundle);
    if(bundles.has(digest))throw Error("integrated_duplicate_bundle");
    bundles.set(digest,bundle);
  }
  const consumed=new Set<string>(),reappraisal:string[]=[];
  const verified=replayInvestigationJournal(value.journal,root,rootDigest,legacy,(action,task)=>{
    if(!action.receiptDigest||consumed.has(action.receiptDigest))return false;
    const receipt=validateBundle(bundles.get(action.receiptDigest),action,task,history,trust,"replay");
    consumed.add(action.receiptDigest);
    if(receipt.reappraisal)reappraisal.push(receipt.receiptDigest);
    return true;
  });
  if(consumed.size!==bundles.size)throw Error("integrated_unused_bundle");
  return {...verified,reappraisal,truth:"not_established" as const};
}
export function appendIntegratedInvestigation(value:Envelope,root:SnapshotPayload,rootDigest:string,legacy:unknown,authority:unknown,trust:Trust,action:InvestigationAction,bundle:Bundle|null){
  const state=replayIntegratedInvestigations(value,root,rootDigest,legacy,authority,trust);
  const history=verifyAuthorityHistory(authority,trust.authority);
  if(!iso(action.at)||!iso(trust.now)||action.at>trust.now||Date.parse(trust.now)-Date.parse(action.at)>300000)throw Error("integrated_admission_clock");
  const task=state.tasks.find(t=>t.id===action.taskId);
  if(!task)throw Error("integrated_task_unknown");
  if(action.kind==="open"){
    if(bundle!==null||action.receiptDigest!==null)throw Error("integrated_open_bundle");
  }else{
    if(value.bundles.length>=MAX_BUNDLES)throw Error("integrated_capacity_reached");
    validateBundle(bundle,action,task,history,trust,"admission");
  }
  const all=bundle?[...value.bundles,bundle]:[...value.bundles];
  const byDigest=new Map(all.map(b=>[historicalDigest(b),b]));
  const journal=appendInvestigationAction(state.journal,root,rootDigest,legacy,action,(a,t)=>{
    validateBundle(byDigest.get(a.receiptDigest??""),a,t,history,trust,"replay");return true;
  });
  const next:Envelope={schema:"brain-integrated-investigations-v1",journal,bundles:all};
  replayIntegratedInvestigations(next,root,rootDigest,legacy,authority,trust);
  return next;
}
