/** Durable attention and proof receipts; persisted only inside executive CAS events. */
import { solvePropositions, type Formula, type ProofResult } from "./propositional-reasoning";
import type { Objective, MemoryContext, LearningResult } from "./executive-model";
export const WORKSPACE_CAPACITY=9;
export type WorkspaceSlot={kind:"context"|"observation"|"knowledge";digest:string;objective:Objective;lastTouched:number};
export type WorkspaceTask={status:"pending"|"evidence_complete"|"needs_evidence";lastAttempt:number|null};
export type CognitiveWorkspace={format:"brain-workspace-v1";capacity:9;sequence:number;focus:Objective;slots:WorkspaceSlot[];tasks:Record<Objective,WorkspaceTask>};
export type ReasoningFact={atom:string;value:boolean;evidenceIds:string[]};
export type ReasoningReceipt={format:"brain-reasoning-v1";facts:ReasoningFact[];query:Formula;result:ProofResult};
export function factsAsPremises(facts:ReasoningFact[]):Formula[]{return facts.map(f=>f.value?{atom:f.atom}:{not:{atom:f.atom}});}
export function compareObservedValues(values:[string|null,string|null],digests:[string,string]):ReasoningReceipt{
  const facts:ReasoningFact[]=[{atom:"left_available",value:values[0]!==null,evidenceIds:[digests[0]]},{atom:"right_available",value:values[1]!==null,evidenceIds:[digests[1]]}];
  if(values[0]!==null&&values[1]!==null)facts.push({atom:"observations_match",value:values[0]===values[1],evidenceIds:digests});
  const query:Formula={atom:"observations_match"};
  return {format:"brain-reasoning-v1",facts,query,result:solvePropositions(factsAsPremises(facts),query)};
}
const core=["deployment_alignment","dependency_currency"] as const;
const objectives=[...core,"repository_default_branch","node_lts_alignment"] as const;
const hex=/^[a-f0-9]{64}$/;
const kinds=["context","observation","knowledge"] as const;
export function advanceWorkspace(prior:CognitiveWorkspace|undefined,sequence:number,objective:Objective,context:MemoryContext,learning:LearningResult,knowledgeDigest:string|null,observations:string[]){
  if(!Number.isSafeInteger(sequence)||sequence!==context.headSequence+1||!objectives.includes(objective))throw Error("workspace_sequence_invalid");
  if(prior&&(prior.format!=="brain-workspace-v1"||prior.capacity!==WORKSPACE_CAPACITY||prior.sequence!==sequence-1||!objectives.includes(prior.focus)||!Array.isArray(prior.slots)||prior.slots.length>WORKSPACE_CAPACITY||
    prior.slots.some(s=>!kinds.includes(s.kind)||!hex.test(s.digest)||!objectives.includes(s.objective)||!Number.isSafeInteger(s.lastTouched)||s.lastTouched<1||s.lastTouched>prior.sequence)||
    core.some(o=>!prior.tasks[o]||!["pending","evidence_complete","needs_evidence"].includes(prior.tasks[o].status)||
    (prior.tasks[o].lastAttempt!==null&&(!Number.isSafeInteger(prior.tasks[o].lastAttempt)||prior.tasks[o].lastAttempt!<1||prior.tasks[o].lastAttempt!>prior.sequence)))))throw Error("workspace_prior_invalid");
  const tasks:Record<Objective,WorkspaceTask>=prior?{...prior.tasks}:{deployment_alignment:{status:"pending",lastAttempt:null},dependency_currency:{status:"pending",lastAttempt:null}} as Record<Objective,WorkspaceTask>;
  tasks[objective]={status:learning.kind==="insufficient_evidence"?"needs_evidence":"evidence_complete",lastAttempt:sequence};
  const key=(s:WorkspaceSlot)=>s.kind+":"+s.digest;
  const slots=new Map<string,WorkspaceSlot>();
  for(const slot of prior?.slots??[]){if(slots.has(key(slot)))throw Error("workspace_duplicate");slots.set(key(slot),slot);}
  function touch(kind:WorkspaceSlot["kind"],digest:string){if(!hex.test(digest))throw Error("workspace_digest_invalid");const slot={kind,digest,objective,lastTouched:sequence};slots.set(key(slot),slot);}
  for(const ref of context.objectives[objective].references)touch("context",ref.digest);
  for(const digest of observations)touch("observation",digest);
  if(knowledgeDigest)touch("knowledge",knowledgeDigest);
  const priority:Record<WorkspaceSlot["kind"],number>={knowledge:3,observation:2,context:1};
  const sorted=[...slots.values()].sort((a,b)=>b.lastTouched-a.lastTouched||priority[b.kind]-priority[a.kind]||key(a).localeCompare(key(b)));
  const kept=sorted.slice(0,WORKSPACE_CAPACITY),evicted=sorted.slice(WORKSPACE_CAPACITY);
  const state:CognitiveWorkspace={format:"brain-workspace-v1",capacity:WORKSPACE_CAPACITY,sequence,focus:objective,slots:kept,tasks};
  // Eviction removes attention only; underlying immutable source remains.
  return {state,evicted};
}
