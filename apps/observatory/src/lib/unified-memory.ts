/** Read-only, deterministic cognitive memory index. Historical records and
 * executive records retain different provenance; co-membership is not a
 * semantic inference. No graph object is a new memory write. */
import { historicalDigest, isHistoricalPayload } from "./historical-memory";
import { verifyExecutiveEvent, verifyExecutiveLink, type ExecutiveEvent } from "./executive-model";
import type { SnapshotPayload } from "./sovereign-persist";

export type HistoryWindow={rootDigest:string;headDigest:string|null;headSequence:number;events:ExecutiveEvent[];
  complete:boolean;nextDigest:string|null;verificationScope:"genesis_to_observed_head"|"bounded_verified_suffix";independentRollbackAnchor:false};
type Kind="checkpoint"|"belief"|"evidence"|"prediction"|"outcome"|"contradiction"|"signal"|"curiosity"|"learning"|"historical_edge"|"attempt"|"observation"|"revision"|"command_reference";
export type MemoryNode={id:string;kind:Kind;authority:"historical"|"executive";sourceDigest:string;recordId:string;label:string};
export type MemoryEdge={from:string;to:string;relation:string};
export type MemoryIssue={nodeId:string;field:string;reason:"missing"|"malformed"|"unresolved";reference?:string};
const rec=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==="object"&&!Array.isArray(v);
const nonempty=(v:unknown):v is string=>typeof v==="string"&&v.trim().length>0;
const hex=/^[a-f0-9]{64}$/;
const collections=[["beliefs","belief"],["evidence","evidence"],["predictions","prediction"],["outcomes","outcome"],["contradictions","contradiction"],["signals","signal"],["curiosity","curiosity"],["learning","learning"],["edges","historical_edge"]] as const;
const label=(row:Record<string,unknown>,fallback:string)=>[row.statement,row.claim,row.title,row.content,row.note,row.event_type].find(nonempty)?.slice(0,240)??fallback;
const historicalId=(kind:string,id:string)=>"historical:"+kind+":"+id;
const executiveId=(kind:string,digest:string)=>"executive:"+kind+":"+digest;
export function buildUnifiedMemory(root:SnapshotPayload,canonicalRootDigest:string,history:HistoryWindow){
  if(!isHistoricalPayload(root)||historicalDigest(root)!==canonicalRootDigest||!hex.test(history.rootDigest))throw Error("memory_root_unverified");
  if(!Number.isSafeInteger(history.headSequence)||history.headSequence<0||history.events.length>32||
    history.complete!==(history.nextDigest===null)||history.verificationScope!==(history.complete?"genesis_to_observed_head":"bounded_verified_suffix")||
    history.independentRollbackAnchor!==false)throw Error("memory_window_invalid");
  const events=history.events.map(e=>verifyExecutiveEvent(e,history.rootDigest));
  const last=events.at(-1),first=events[0];
  if((last?.digest??null)!==history.headDigest||(last?.after.sequence??0)!==history.headSequence||
    (first?.previousDigest??null)!==history.nextDigest||
    (history.complete&&first&&first.after.sequence!==1))throw Error("memory_window_head_mismatch");
  for(let i=0;i<events.length;i++){
    if(i>0||history.complete)verifyExecutiveLink(events[i],events[i-1]??null);
    if(i>0&&events[i].after.sequence!==events[i-1].after.sequence+1)throw Error("memory_window_sequence_gap");
  }
  const nodes:MemoryNode[]=[],edges:MemoryEdge[]=[],issues:MemoryIssue[]=[];
  const index=new Map<string,MemoryNode>(),edgeKeys=new Set<string>();
  function node(n:MemoryNode){const prior=index.get(n.id);if(prior){if(historicalDigest(prior)!==historicalDigest(n))throw Error("memory_node_collision");return;}if(nodes.length>=4096)throw Error("memory_node_budget");nodes.push(n);index.set(n.id,n);}
  function issue(i:MemoryIssue){if(issues.length>=8192)throw Error("memory_issue_budget");issues.push(i);}
  function link(from:string,to:string,relation:string,field=relation){
    if(!index.has(from))throw Error("memory_origin_missing");
    if(!index.has(to)){issue({nodeId:from,field,reason:"unresolved",reference:to});return;}
    const e={from,to,relation},key=JSON.stringify(e);
    if(!edgeKeys.has(key)){if(edges.length>=16384)throw Error("memory_edge_budget");edges.push(e);edgeKeys.add(key);}
  }
  const rootId="checkpoint:"+canonicalRootDigest;
  node({id:rootId,kind:"checkpoint",authority:"historical",sourceDigest:canonicalRootDigest,recordId:root.identityDigest,label:"Verified historical checkpoint"});
  const records:{id:string;kind:Kind;row:Record<string,unknown>}[]=[];
  for(const [field,kind] of collections)for(const [ordinal,value] of root[field].entries()){
    if(!rec(value))throw Error("memory_historical_record_invalid");
    const rid=nonempty(value.id)?value.id:"unidentified:"+ordinal+":"+historicalDigest(value);
    const id=historicalId(kind,rid);
    node({id,kind,authority:"historical",sourceDigest:historicalDigest(value),recordId:rid,label:label(value,kind)});
    if(!nonempty(value.id))issue({nodeId:id,field:"id",reason:"missing"});
    records.push({id,kind,row:value});link(rootId,id,"contains_historical_record");
  }
  const list=(id:string,row:Record<string,unknown>,field:string,kind:Kind,relation:string)=>{
    const value=row[field];if(value===undefined||value===null){issue({nodeId:id,field,reason:"missing"});return;}
    if(!Array.isArray(value)){issue({nodeId:id,field,reason:"malformed"});return;}
    for(const v of value){if(!nonempty(v)){issue({nodeId:id,field,reason:"malformed"});continue;}link(id,historicalId(kind,v),relation,field);}
  };
  const single=(id:string,row:Record<string,unknown>,field:string,kind:Kind,relation:string)=>{
    const v=row[field];if(v===undefined||v===null){issue({nodeId:id,field,reason:"missing"});return;}
    if(!nonempty(v)){issue({nodeId:id,field,reason:"malformed"});return;}link(id,historicalId(kind,v),relation,field);
  };
  for(const {id,kind,row} of records){
    if(kind==="belief"){list(id,row,"evidence_ids","evidence","references_evidence");list(id,row,"contradiction_ids","contradiction","references_contradiction");}
    if(kind==="evidence"){list(id,row,"belief_ids","belief","references_belief");if(!nonempty(row.source_id))issue({nodeId:id,field:"source_id",reason:row.source_id==null?"missing":"malformed"});}
    if(kind==="contradiction"){
      if(row.belief_ids===undefined&&nonempty(row.left)&&nonempty(row.right)&&row.left!==row.right){link(id,historicalId("belief",row.left),"historical_left");link(id,historicalId("belief",row.right),"historical_right");}
      else list(id,row,"belief_ids","belief","references_belief");
      list(id,row,"supporting_evidence_ids","evidence","references_support");list(id,row,"contradicting_evidence_ids","evidence","references_contradiction_evidence");
      if(!nonempty(row.status))issue({nodeId:id,field:"status",reason:row.status==null?"missing":"malformed"});
    }
    if(kind==="prediction")single(id,row,"belief_id","belief","predicts_for");
    if(kind==="outcome")single(id,row,"prediction_id","prediction","outcome_of");
  }
  for(const e of events){
    const id=executiveId("attempt",e.digest);
    node({id,kind:"attempt",authority:"executive",sourceDigest:e.digest,recordId:e.digest,label:e.objective+": "+e.decision});
    link(rootId,id,"root_anchored_attempt");
    for(const o of e.observations){const d=historicalDigest(o),oid=executiveId("observation",d);
      node({id:oid,kind:"observation",authority:"executive",sourceDigest:d,recordId:d,label:o.source+(o.failure?": "+o.failure:"")});
      link(id,oid,"recorded_observation");}
    if(e.revision){const r=e.revision,rid=executiveId("revision",r.digest);
      node({id:rid,kind:"revision",authority:"executive",sourceDigest:r.digest,recordId:r.digest,label:r.statement});
      link(id,rid,"committed_revision");
    }
    for(const c of e.commandBatch??[]){const cid=executiveId("command_reference",c.digest);
      node({id:cid,kind:"command_reference",authority:"executive",sourceDigest:c.digest,recordId:c.id,label:"Recorded command reference "+c.sequence});
      link(id,cid,"references_command");}
  }
  for(const e of events){
    const id=executiveId("attempt",e.digest);
    if(e.previousDigest)link(id,executiveId("attempt",e.previousDigest),"previous_attempt");
    if(e.memoryContext){
      for(const ref of e.memoryContext.objectives[e.objective].references){
        const target=nodes.find(n=>n.authority==="historical"&&n.kind===ref.kind&&n.sourceDigest===ref.digest);
        if(target)link(id,target.id,"retrieved_context");
        else issue({nodeId:id,field:"memory_context",reason:"unresolved",reference:ref.digest});
      }
      if(e.learningResult?.priorDigest)link(id,executiveId("revision",e.learningResult.priorDigest),"compared_prior_knowledge");
    }
    if(e.revision){const rid=executiveId("revision",e.revision.digest);
      for(const digest of e.revision.evidenceIds)link(rid,executiveId("observation",digest),"based_on_observation");
      if(e.revision.supersedes)link(rid,executiveId("revision",e.revision.supersedes),"supersedes");}
  }
  return {format:"brain-unified-memory-v1" as const,canonicalRootDigest,rawRootDigest:history.rootDigest,
    checkpointCycles:root.ticks,headDigest:history.headDigest,headSequence:history.headSequence,
    historyComplete:history.complete,nextDigest:history.nextDigest,verificationScope:history.verificationScope,
    independentRollbackAnchor:false as const,nodes,edges,issues};
}
export type UnifiedMemory=ReturnType<typeof buildUnifiedMemory>;
/** Bounded deterministic retrieval. No relevance score or factual confidence
 * is synthesized; match names, record IDs and labels only. */
export function queryUnifiedMemory(graph:UnifiedMemory,query:string,limit=20){
  if(query.length>240||!Number.isSafeInteger(limit)||limit<1||limit>50)throw Error("memory_query_invalid");
  const q=query.trim().toLowerCase();
  const hits=graph.nodes.filter(n=>!q||[n.id,n.recordId,n.label,n.kind,n.authority].some(v=>v.toLowerCase().includes(q)));
  return {total:hits.length,items:hits.slice(0,limit),truncated:hits.length>limit};
}
