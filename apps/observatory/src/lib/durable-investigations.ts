/** B22-024: single conditional publication point for integrated investigations.
 * All objects before pointer publication are uncommitted. An independent anchor
 * is required on every call; an explicit sequence-zero anchor permits bootstrap.
 * Bounded full-envelope version objects are a migration step, not an unbounded
 * segmented ledger. No production route invokes this candidate.
 */
import {historicalDigest} from "./historical-memory";
import {emptyIntegratedInvestigations,replayIntegratedInvestigations,appendIntegratedInvestigation} from "./integrated-investigations";
import type {InvestigationAction} from "./investigation-lifecycle";
import type {SnapshotPayload} from "./sovereign-persist";

type Envelope=ReturnType<typeof emptyIntegratedInvestigations>;
type Bundle=Parameters<typeof appendIntegratedInvestigation>[7];
type Trust=Parameters<typeof appendIntegratedInvestigation>[5];
export type InvestigationStorage={read:(path:string)=>Promise<{value:unknown;etag:string}|null>;
  create:(path:string,value:unknown)=>Promise<void>;
  publish:(path:string,value:unknown,etag:string|null)=>Promise<void>};
export type InvestigationAnchor={sequence:number;digest:string};
const hex=/^[a-f0-9]{64}$/;
const validDigest=(v:unknown):v is string=>typeof v==="string"&&hex.test(v);
const record=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==="object"&&!Array.isArray(v);
const MAX_BYTES=1048576;
function bounded(value:unknown){
  const body=JSON.stringify(value);
  if(typeof body!=="string"||Buffer.byteLength(body)>MAX_BYTES)throw Error("investigation_object_size_limit");
  return body;
}
export function durableInvestigations(storage:InvestigationStorage,root:SnapshotPayload,rootDigest:string,legacy:unknown){
  if(!validDigest(rootDigest))throw Error("investigation_root_invalid");
  const initial=emptyIntegratedInvestigations(root,rootDigest,legacy);
  const legacyHead=initial.journal.legacyHead;
  const prefix=`sovereign/investigations/v2/${rootDigest}/${legacyHead}`;
  const headPath=prefix+"/head.json";
  const path=(digest:string)=>prefix+"/versions/"+digest+".json";
  function pointer(value:Envelope){
    bounded(value);
    const last=value.journal.events.at(-1);
    return {schema:"brain-investigation-head-v1",rootDigest,legacyHead,sequence:value.journal.events.length,
      eventDigest:last?.digest??legacyHead,versionDigest:historicalDigest(value)};
  }
  function anchorCheck(value:Envelope,anchor:InvestigationAnchor){
    if(!anchor||!Number.isSafeInteger(anchor.sequence)||anchor.sequence<0||!validDigest(anchor.digest))
      throw Error("investigation_anchor_invalid");
    if(anchor.sequence>value.journal.events.length)throw Error("investigation_anchor_ahead");
    const actual=anchor.sequence===0?legacyHead:value.journal.events[anchor.sequence-1]?.digest;
    if(actual!==anchor.digest)throw Error("investigation_anchor_mismatch");
  }
  function verifyEnvelope(value:unknown,authority:unknown,trust:Trust){
    bounded(value);
    replayIntegratedInvestigations(value,root,rootDigest,legacy,authority,trust);
    return value as Envelope;
  }
  async function read(authority:unknown,trust:Trust,anchor:InvestigationAnchor){
    const h=await storage.read(headPath);
    if(!h){
      const envelope=verifyEnvelope(initial,authority,trust);
      anchorCheck(envelope,anchor);
      return {envelope,head:pointer(envelope),etag:null};
    }
    if(!h.etag||!record(h.value)||!validDigest(h.value.versionDigest))throw Error("investigation_head_invalid");
    bounded(h.value);
    const stored=await storage.read(path(h.value.versionDigest));
    if(!stored)throw Error("investigation_version_missing");
    const envelope=verifyEnvelope(stored.value,authority,trust);
    const head=pointer(envelope);
    if(head.sequence<1||historicalDigest(head)!==historicalDigest(h.value))throw Error("investigation_head_mismatch");
    anchorCheck(envelope,anchor);
    return {envelope,head,etag:h.etag};
  }
  function matches(value:Envelope,action:InvestigationAction,bundle:Bundle){
    const e=value.journal.events.find(e=>e.requestDigest===action.requestDigest);
    if(!e)return null;
    const actual={taskId:e.taskId,kind:e.kind,at:e.at,requestDigest:e.requestDigest,receiptDigest:e.receiptDigest};
    if(historicalDigest(actual)!==historicalDigest(action)||
      (bundle===null?e.receiptDigest!==null:historicalDigest(bundle)!==e.receiptDigest))
      throw Error("investigation_request_conflict");
    return e;
  }
  async function submit(authority:unknown,trust:Trust,anchor:InvestigationAnchor,action:InvestigationAction,bundle:Bundle){
    const current=await read(authority,trust,anchor);
    const existing=matches(current.envelope,action,bundle);
    if(existing)return {status:"already_committed" as const,event:existing,head:current.head};
    const candidate=appendIntegratedInvestigation(current.envelope,root,rootDigest,legacy,authority,trust,action,bundle);
    const head=pointer(candidate),event=candidate.journal.events.at(-1)!;
    try{await storage.create(path(head.versionDigest),candidate);}catch{/* exact immutable readback below */}
    const saved=await storage.read(path(head.versionDigest));
    if(!saved||historicalDigest(verifyEnvelope(saved.value,authority,trust))!==head.versionDigest)
      throw Error("investigation_version_unconfirmed");
    let uncertain=false;
    try{await storage.publish(headPath,head,current.etag);}catch{uncertain=true;}
    const observed=await read(authority,trust,anchor);
    // A later concurrent commit may already have advanced beyond our event.
    const committed=matches(observed.envelope,action,bundle);
    if(!committed||committed.digest!==event.digest)throw Error("investigation_commit_conflict_or_unconfirmed");
    return {status:uncertain?"committed_reconciled" as const:"committed" as const,event:committed,head:observed.head};
  }
  return {read,submit};
}
