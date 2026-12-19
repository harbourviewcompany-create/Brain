/** Incremental storage for the existing integrated investigation contract.
 * Shares the v2 head CAS: old readers refuse the new head instead of writing
 * a competing history. Migration is explicit, verified, and never deletes
 * old versions. Replay remains bounded by the existing semantic limits.
 */
import {historicalDigest} from "./historical-memory";
import {emptyIntegratedInvestigations,replayIntegratedInvestigations,appendIntegratedInvestigation} from "./integrated-investigations";
import {durableInvestigations,type InvestigationStorage,type InvestigationAnchor} from "./durable-investigations";
import type {InvestigationAction} from "./investigation-lifecycle";
import type {SnapshotPayload} from "./sovereign-persist";

type Envelope=ReturnType<typeof emptyIntegratedInvestigations>;
type Event=Envelope["journal"]["events"][number];
type Bundle=Envelope["bundles"][number];
type Trust=Parameters<typeof appendIntegratedInvestigation>[5];
type Item={event:Event;bundle:Bundle|null};
type Page={schema:"brain-investigation-segment-v1";rootDigest:string;legacyHead:string;
  previousDigest:string|null;start:number;items:Item[]};
const PAGE_SIZE=16,MAX_EVENTS=4096,MAX_BYTES=1048576;
const hex=(x:unknown):x is string=>typeof x==="string"&&/^[a-f0-9]{64}$/.test(x);
const object=(x:unknown):x is Record<string,unknown>=>x!==null&&typeof x==="object"&&!Array.isArray(x);
function bounded(x:unknown){
  const body=JSON.stringify(x);
  if(typeof body!=="string"||Buffer.byteLength(body)>MAX_BYTES)throw Error("segment_object_size_limit");
}
export function segmentedInvestigations(storage:InvestigationStorage,root:SnapshotPayload,rootDigest:string,legacy:unknown){
  if(!hex(rootDigest))throw Error("segment_root_invalid");
  const seed=emptyIntegratedInvestigations(root,rootDigest,legacy),legacyHead=seed.journal.legacyHead;
  const prefix=`sovereign/investigations/v2/${rootDigest}/${legacyHead}`;
  const headPath=prefix+"/head.json",path=(digest:string)=>prefix+"/segments/"+digest+".json";
  const old=durableInvestigations(storage,root,rootDigest,legacy);
  function pointer(envelope:Envelope,segmentDigest:string|null){
    return {schema:"brain-investigation-segment-head-v1",rootDigest,legacyHead,
      sequence:envelope.journal.events.length,eventDigest:envelope.journal.events.at(-1)?.digest??legacyHead,segmentDigest};
  }
  function anchorCheck(envelope:Envelope,anchor:InvestigationAnchor){
    if(!anchor||!Number.isSafeInteger(anchor.sequence)||anchor.sequence<0||!hex(anchor.digest))throw Error("segment_anchor_invalid");
    if(anchor.sequence>envelope.journal.events.length)throw Error("segment_anchor_ahead");
    if((anchor.sequence===0?legacyHead:envelope.journal.events[anchor.sequence-1]?.digest)!==anchor.digest)throw Error("segment_anchor_mismatch");
  }
  function replay(envelope:Envelope,authority:unknown,trust:Trust,anchor:InvestigationAnchor){
    replayIntegratedInvestigations(envelope,root,rootDigest,legacy,authority,trust);anchorCheck(envelope,anchor);
    return envelope;
  }
  async function readPage(digest:string):Promise<Page>{
    if(!hex(digest))throw Error("segment_address_invalid");
    const saved=await storage.read(path(digest));
    if(!saved)throw Error("segment_missing");
    const x=saved.value;bounded(x);
    if(!object(x)||Object.keys(x).sort().join("|")!=="items|legacyHead|previousDigest|rootDigest|schema|start"||
      x.schema!=="brain-investigation-segment-v1"||x.rootDigest!==rootDigest||x.legacyHead!==legacyHead||
      typeof x.start!=="number"||!Number.isSafeInteger(x.start)||x.start<1||(x.start-1)%PAGE_SIZE!==0||
      (x.previousDigest!==null&&!hex(x.previousDigest))||!Array.isArray(x.items)||x.items.length<1||x.items.length>PAGE_SIZE||
      historicalDigest(x)!==digest)throw Error("segment_invalid");
    const page=x as unknown as Page;
    for(let i=0;i<page.items.length;i++){
      const item=page.items[i];
      if(!object(item)||Object.keys(item).sort().join("|")!=="bundle|event"||!object(item.event)||
        item.event.sequence!==page.start+i||
        (item.bundle===null?item.event.receiptDigest!==null:historicalDigest(item.bundle)!==item.event.receiptDigest))throw Error("segment_item_invalid");
    }
    return page;
  }
  async function createPage(page:Page){
    bounded(page);const digest=historicalDigest(page);
    try{await storage.create(path(digest),page);}catch{/* verify exact immutable content */}
    await readPage(digest);return digest;
  }
  async function read(authority:unknown,trust:Trust,anchor:InvestigationAnchor){
    const h=await storage.read(headPath);
    if(!h)return {format:"empty" as const,envelope:replay(seed,authority,trust,anchor),head:pointer(seed,null),etag:null,tail:null as Page|null};
    if(!h.etag||!object(h.value))throw Error("segment_head_invalid");
    if(h.value.schema==="brain-investigation-head-v1"){
      const previous=await old.read(authority,trust,anchor);
      if(previous.etag!==h.etag)throw Error("segment_head_changed_retry");
      return {format:"legacy" as const,envelope:previous.envelope,head:pointer(previous.envelope,null),etag:previous.etag,tail:null as Page|null};
    }
    const raw=h.value;bounded(raw);
    if(raw.schema!=="brain-investigation-segment-head-v1"||raw.rootDigest!==rootDigest||raw.legacyHead!==legacyHead||
      typeof raw.sequence!=="number"||!Number.isSafeInteger(raw.sequence)||raw.sequence<1||raw.sequence>MAX_EVENTS||!hex(raw.segmentDigest))throw Error("segment_head_invalid");
    const pages:Page[]=[];let next:string|null=raw.segmentDigest,end=raw.sequence;
    while(next!==null){
      if(pages.length>=Math.ceil(MAX_EVENTS/PAGE_SIZE))throw Error("segment_chain_limit");
      const page=await readPage(next);
      if(page.start+page.items.length-1!==end||(pages.length>0&&page.items.length!==PAGE_SIZE))throw Error("segment_sequence_gap");
      pages.push(page);end=page.start-1;next=page.previousDigest;
    }
    if(end!==0)throw Error("segment_chain_truncated");
    const items=pages.slice().reverse().flatMap(p=>p.items);
    const envelope:Envelope={schema:seed.schema,journal:{...seed.journal,events:items.map(i=>i.event)},bundles:items.flatMap(i=>i.bundle===null?[]:[i.bundle])};
    replay(envelope,authority,trust,anchor);
    const head=pointer(envelope,raw.segmentDigest);
    if(historicalDigest(head)!==historicalDigest(raw))throw Error("segment_head_mismatch");
    return {format:"segmented" as const,envelope,head,etag:h.etag,tail:pages[0]};
  }
  function itemFor(event:Event,envelope:Envelope):Item{
    const bundle=event.receiptDigest===null?null:envelope.bundles.find(b=>historicalDigest(b)===event.receiptDigest);
    if(bundle===undefined)throw Error("segment_bundle_missing");
    return {event,bundle};
  }
  async function migrate(authority:unknown,trust:Trust,anchor:InvestigationAnchor){
    const current=await read(authority,trust,anchor);
    if(current.format!=="legacy")return {status:"not_required" as const,head:current.head};
    const items=current.envelope.journal.events.map(e=>itemFor(e,current.envelope));
    const reconstructed={...current.envelope,bundles:items.flatMap(i=>i.bundle===null?[]:[i.bundle])};
    if(historicalDigest(reconstructed)!==historicalDigest(current.envelope))throw Error("segment_migration_order_mismatch");
    let digest:string|null=null;
    for(let i=0;i<items.length;i+=PAGE_SIZE){
      digest=await createPage({schema:"brain-investigation-segment-v1",rootDigest,legacyHead,previousDigest:digest,start:i+1,items:items.slice(i,i+PAGE_SIZE)});
    }
    if(!digest)throw Error("segment_migration_empty");
    const head=pointer(current.envelope,digest);
    try{await storage.publish(headPath,head,current.etag);}catch{/* reconcile exact state */}
    const observed=await read(authority,trust,anchor);
    if(observed.format!=="segmented"||historicalDigest(observed.envelope)!==historicalDigest(current.envelope))throw Error("segment_migration_unconfirmed");
    return {status:"migrated" as const,head:observed.head};
  }
  async function submit(authority:unknown,trust:Trust,anchor:InvestigationAnchor,action:InvestigationAction,bundle:Bundle|null){
    const current=await read(authority,trust,anchor);
    if(current.format==="legacy")throw Error("segment_explicit_migration_required");
    function matches(envelope:Envelope){
      const event=envelope.journal.events.find(e=>e.requestDigest===action.requestDigest);
      if(!event)return null;
      if(historicalDigest({taskId:event.taskId,kind:event.kind,at:event.at,requestDigest:event.requestDigest,receiptDigest:event.receiptDigest})!==historicalDigest(action)||
        (bundle===null?event.receiptDigest!==null:historicalDigest(bundle)!==event.receiptDigest))throw Error("segment_request_conflict");
      return event;
    }
    const existing=matches(current.envelope);
    if(existing)return {status:"already_committed" as const,event:existing,head:current.head};
    const candidate=appendIntegratedInvestigation(current.envelope,root,rootDigest,legacy,authority,trust,action,bundle);
    const event=candidate.journal.events.at(-1)!,item=itemFor(event,candidate);
    const tail=current.tail;
    const page:Page=tail&&tail.items.length<PAGE_SIZE?{...tail,items:[...tail.items,item]}:
      {schema:"brain-investigation-segment-v1",rootDigest,legacyHead,previousDigest:current.head.segmentDigest,start:event.sequence,items:[item]};
    const digest=await createPage(page),head=pointer(candidate,digest);
    let uncertain=false;
    try{await storage.publish(headPath,head,current.etag);}catch{uncertain=true;}
    const observed=await read(authority,trust,anchor);
    const committed=matches(observed.envelope);
    if(!committed||committed.digest!==event.digest)throw Error("segment_commit_conflict_or_unconfirmed");
    return {status:uncertain?"committed_reconciled" as const:"committed" as const,event:committed,head:observed.head};
  }
  return {read,migrate,submit};
}
