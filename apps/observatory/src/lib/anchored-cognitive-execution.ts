/** One execution boundary over the existing segmented investigation writer.
 * Learning is a deterministic projection of committed review events, not a
 * second mutable journal. Historical confidence is never rewritten.
 * Independent checkpoint and capture services are explicit trusted ports.
 */
import {createHash,createPublicKey,verify} from "node:crypto";
import {historicalDigest} from "./historical-memory";
import {verifyAuthorityHistory} from "./authority-history";
import {segmentedInvestigations} from "./segmented-investigations";
import {replayIntegratedInvestigations,appendIntegratedInvestigation} from "./integrated-investigations";
import type {InvestigationAction} from "./investigation-lifecycle";
import type {InvestigationStorage,InvestigationAnchor} from "./durable-investigations";
import type {SnapshotPayload} from "./sovereign-persist";

type Trust=Parameters<typeof appendIntegratedInvestigation>[5];
type Bundle=NonNullable<Parameters<typeof appendIntegratedInvestigation>[7]>;
type Task=ReturnType<typeof replayIntegratedInvestigations>["tasks"][number];
type Capture={digest:string;bytes:Uint8Array};
export type CommittedLearningRecord={eventDigest:string;sequence:number;taskId:string;beliefId:string;predictionId:string|null;
  investigationId:string;reviewDigest:string;disposition:Bundle["disposition"];artifactDigests:string[];
  status:"awaiting_checkpoint"|"reappraisal_required"|"artifact_unavailable"|"reviewed_evidence";confidenceChange:null;truth:"not_established"};
export type SignedCheckpoint={schema:"brain-cognitive-checkpoint-v1";rootDigest:string;legacyHead:string;
  sequence:number;digest:string;observedAt:string;signature:string};
export type CheckpointPort={read:()=>Promise<unknown>;
  advance:(expected:SignedCheckpoint,candidate:InvestigationAnchor)=>Promise<void>};
export type CapturePort={read:(digest:string)=>Promise<Uint8Array|null>;
  create:(digest:string,bytes:Uint8Array)=>Promise<void>};
const hex=(x:unknown):x is string=>typeof x==="string"&&/^[a-f0-9]{64}$/.test(x);
const iso=(x:unknown):x is string=>typeof x==="string"&&Number.isFinite(Date.parse(x))&&new Date(x).toISOString()===x;
const obj=(x:unknown):x is Record<string,unknown>=>x!==null&&typeof x==="object"&&!Array.isArray(x);
/** Resolve exactly one original claim at the untrusted snapshot boundary.
 * Never coerce an invalid historical record or select an ambiguous identity. */
export function resolveAnchoredClaim(beliefs:readonly unknown[],beliefId:string):string{
  const matches=beliefs.filter(b=>obj(b)&&b.id===beliefId);
  const belief=matches[0];
  if(matches.length!==1||!obj(belief)||typeof belief.statement!=="string"||!belief.statement.trim())
    throw Error("anchored_acquisition_claim_missing");
  return belief.statement;
}
export function checkpointSigningMessage(checkpoint:Omit<SignedCheckpoint,"signature">){
  return Buffer.from("brain-cognitive-checkpoint-v1:"+historicalDigest(checkpoint),"utf8");
}
export function verifyCognitiveCheckpoint(input:unknown,rootDigest:string,legacyHead:string,publicKeyPem:string,now:string):SignedCheckpoint{
  if(!obj(input)||Object.keys(input).sort().join("|")!=="digest|legacyHead|observedAt|rootDigest|schema|sequence|signature"||
    input.schema!=="brain-cognitive-checkpoint-v1"||input.rootDigest!==rootDigest||input.legacyHead!==legacyHead||
    typeof input.sequence!=="number"||!Number.isSafeInteger(input.sequence)||input.sequence<0||!hex(input.digest)||
    (input.sequence===0&&input.digest!==legacyHead)||!iso(input.observedAt)||!iso(now)||input.observedAt>now||
    Date.parse(now)-Date.parse(input.observedAt)>300000||typeof input.signature!=="string"||!/^[A-Za-z0-9_-]{86}$/.test(input.signature))
    throw Error("cognitive_checkpoint_invalid_or_stale");
  const checkpoint=input as unknown as SignedCheckpoint,{signature,...unsigned}=checkpoint;
  const key=createPublicKey(publicKeyPem);
  if(key.asymmetricKeyType!=="ed25519"||Buffer.from(signature,"base64url").toString("base64url")!==signature||
    !verify(null,checkpointSigningMessage(unsigned),key,Buffer.from(signature,"base64url")))throw Error("cognitive_checkpoint_signature_invalid");
  return checkpoint;
}
function captureValid(digest:string,bytes:Uint8Array|null){
  return !!bytes&&bytes.byteLength>0&&bytes.byteLength<=262144&&createHash("sha256").update(bytes).digest("hex")===digest;
}
export function anchoredCognitiveExecution(storage:InvestigationStorage,captures:CapturePort,checkpoints:CheckpointPort,
  checkpointPublicKeyPem:string,root:SnapshotPayload,rootDigest:string,legacy:unknown,legacyHead:string,clock:()=>string=()=>new Date().toISOString()){
  const ledger=segmentedInvestigations(storage,root,rootDigest,legacy);
  async function checkpoint(authority:unknown,trust:Trust){
    // Independent key must not be the governance or review-witness key.
    const der=(pem:string)=>createPublicKey(pem).export({type:"spki",format:"der"});
    const fp=der(checkpointPublicKeyPem).toString("base64");
    const history=verifyAuthorityHistory(authority,trust.authority);
    if(history.entries.some(e=>e.fingerprint===fp)||der(checkpointPublicKeyPem).equals(der(trust.authority.governancePublicKeyPem))||
      der(checkpointPublicKeyPem).equals(der(trust.witnessPublicKeyPem)))throw Error("cognitive_checkpoint_not_independent");
    const signed=await checkpoints.read();
    return verifyCognitiveCheckpoint(signed,rootDigest,legacyHead,checkpointPublicKeyPem,clock());
  }
  async function state(authority:unknown,trust:Trust){
    const anchor=await checkpoint(authority,trust);
    trust={...trust,now:clock()};
    const saved=await ledger.read(authority,trust,anchor);
    if(saved.head.legacyHead!==legacyHead)throw Error("cognitive_legacy_head_mismatch");
    const verified=replayIntegratedInvestigations(saved.envelope,root,rootDigest,legacy,authority,trust);
    const learning:CommittedLearningRecord[]=[];
    const byDigest=new Map(saved.envelope.bundles.map(b=>[historicalDigest(b),b]));
    const compromised=new Set(verified.reappraisal);
    for(const event of saved.envelope.journal.events){
      if(event.kind!=="record_review"||!event.receiptDigest)continue;
      const bundle=byDigest.get(event.receiptDigest);
      if(!bundle)throw Error("cognitive_review_missing");
      let available=true;
      for(const e of bundle.evidence)if(!captureValid(e.artifactDigest,await captures.read(e.artifactDigest)))available=false;
      const task=verified.tasks.find(t=>t.id===event.taskId);
      if(!task)throw Error("cognitive_task_missing");
      const anchored=event.sequence<=anchor.sequence;
      learning.push({eventDigest:event.digest,sequence:event.sequence,taskId:task.id,beliefId:task.beliefId,predictionId:task.predictionId,
        investigationId:event.investigationId,reviewDigest:event.receiptDigest,disposition:bundle.disposition,artifactDigests:bundle.evidence.map(e=>e.artifactDigest),
        status:!anchored?"awaiting_checkpoint":compromised.has(event.receiptDigest)?"reappraisal_required":!available?"artifact_unavailable":"reviewed_evidence",
        confidenceChange:null,truth:"not_established" as const});
    }
    // The current qualitative belief assessment is derived from the same
    // committed review event. Reopening never silently carries an old verdict
    // into a new round. Prior revisions remain available in learning.
    const beliefAssessments=verified.tasks.filter(t=>t.kind==="evidence_review").map(task=>{
      const active=learning.find(l=>l.reviewDigest===task.reviewDigest&&l.investigationId===task.investigationId);
      const status=active?.status==="reviewed_evidence"?active.disposition==="supports"?"supported_by_review":active.disposition==="contradicts"?"contradicted_by_review":"inconclusive":
        active?.status??"review_pending";
      return {beliefId:task.beliefId,investigationId:task.investigationId,status,
        revisionEventDigest:active?.eventDigest??null,legacyConfidencePreserved:true,calibratedConfidence:null,truth:"not_established" as const};
    });
    return {anchor,saved,tasks:verified.tasks,learning,beliefAssessments,checkpointPending:saved.head.sequence!==anchor.sequence};
  }
  async function advance(authority:unknown,trust:Trust){
    const before=await state(authority,trust);
    if(!before.checkpointPending)return before;
    // External service must independently verify and monotonically CAS its head.
    try{await checkpoints.advance(before.anchor,{sequence:before.saved.head.sequence,digest:before.saved.head.eventDigest});}catch{/* read back */}
    const after=await state(authority,{...trust,now:clock()});
    if(after.checkpointPending||after.anchor.sequence<before.saved.head.sequence||
      after.saved.envelope.journal.events[before.saved.head.sequence-1]?.digest!==before.saved.head.eventDigest)throw Error("cognitive_checkpoint_publication_pending");
    return after;
  }
  async function execute(authority:unknown,trust:Trust,action:InvestigationAction,bundle:Bundle|null,artifacts:readonly Capture[]){
    trust={...trust,now:clock()};
    const before=await state(authority,trust);
    if(before.checkpointPending)throw Error("cognitive_checkpoint_reconciliation_required");
    const required=new Set(bundle?.evidence.map(e=>e.artifactDigest)??[]);
    if(artifacts.length>32||artifacts.length!==required.size||new Set(artifacts.map(a=>a.digest)).size!==artifacts.length||
      artifacts.some(a=>!required.has(a.digest)||!captureValid(a.digest,a.bytes)))throw Error("cognitive_artifacts_invalid");
    // Validate admission before any immutable capture writes.
    const existing=before.saved.envelope.journal.events.find(e=>e.requestDigest===action.requestDigest);
    if(existing){
      if(historicalDigest({taskId:existing.taskId,kind:existing.kind,at:existing.at,requestDigest:existing.requestDigest,receiptDigest:existing.receiptDigest})!==historicalDigest(action)||
        (bundle===null?existing.receiptDigest!==null:historicalDigest(bundle)!==existing.receiptDigest))throw Error("cognitive_request_conflict");
    }else appendIntegratedInvestigation(before.saved.envelope,root,rootDigest,legacy,authority,{...trust,now:clock()},action,bundle);
    for(const artifact of artifacts){
      try{await captures.create(artifact.digest,artifact.bytes);}catch{/* verify existing bytes */}
      if(!captureValid(artifact.digest,await captures.read(artifact.digest)))throw Error("cognitive_artifact_write_unconfirmed");
    }
    const committed=await ledger.submit(authority,{...trust,now:clock()},before.anchor,action,bundle);
    try{
      const after=await advance(authority,trust);
      if(after.anchor.sequence<committed.event.sequence||after.saved.envelope.journal.events[committed.event.sequence-1]?.digest!==committed.event.digest)throw Error("cognitive_commit_not_anchored");
      return {status:"anchored" as const,committed,learning:after.learning,beliefAssessments:after.beliefAssessments};
    }catch{
      // The transaction may be committed but is NOT independently anchored.
      // No second memory write or success assertion on an uncertain checkpoint.
      return {status:"committed_checkpoint_pending" as const,committed,learning:[],beliefAssessments:[]};
    }
  }
  async function select(authority:unknown,trust:Trust,requestedTaskId?:string){
    const current=await state(authority,trust);
    if(current.checkpointPending)throw Error("cognitive_checkpoint_reconciliation_required");
    const reappraisal=new Set(current.learning.filter(l=>l.status==="reappraisal_required"||l.status==="artifact_unavailable").map(l=>l.reviewDigest));
    const pending=current.tasks.filter(t=>t.status!=="review_recorded"||(t.reviewDigest!==null&&reappraisal.has(t.reviewDigest)));
    const task=requestedTaskId?pending.find(t=>t.id===requestedTaskId)??null:pending.find(t=>t.status==="queued")??pending[0]??null;
    if(requestedTaskId&&!task)throw Error("cognitive_requested_task_unavailable");
    return {task,learning:current.learning,beliefAssessments:current.beliefAssessments};
  }
  async function run(authority:unknown,trust:Trust,acquire:(task:Readonly<Task>,context:Readonly<{learning:Awaited<ReturnType<typeof state>>["learning"];beliefAssessments:Awaited<ReturnType<typeof state>>["beliefAssessments"]}>)=>Promise<{action:InvestigationAction;bundle:Bundle|null;artifacts:readonly Capture[]}>,requestedTaskId?:string){
    const selected=await select(authority,trust,requestedTaskId);
    if(!selected.task)return {status:"idle" as const,learning:selected.learning,beliefAssessments:selected.beliefAssessments};
    const input=await acquire(Object.freeze({...selected.task}),structuredClone({learning:selected.learning,beliefAssessments:selected.beliefAssessments}));
    if(input.action.taskId!==selected.task.id)throw Error("cognitive_acquisition_task_mismatch");
    const now=clock();
    if(!iso(now)||!iso(input.action.at)||input.action.at>now||Date.parse(now)-Date.parse(input.action.at)>300000)throw Error("cognitive_acquisition_clock_invalid");
    // Admission uses a fresh trusted runtime clock; the signed witness time may precede it within the bounded window.
    return execute(authority,{...trust,now},input.action,input.bundle,input.artifacts);
  }
  return {state,advance,execute,select,run};
}
