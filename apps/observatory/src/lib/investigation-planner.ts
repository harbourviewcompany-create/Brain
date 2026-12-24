import {historicalDigest} from "./historical-memory";
import {CAPABILITIES,CAPABILITY_PROTOCOL,resolveCapability,type Objective,type LearningResult,type ExecutiveEvent} from "./executive-model";
import {solvePropositions,type Formula} from "./propositional-reasoning";
export type PlanRequest={goal:string;checks:{id:string;objective:Objective;dependsOn:string[]}[];query:Formula};
export type PlanState={request:PlanRequest;id:string;commandId?:string;results:Record<string,{value:boolean;sequence:number;evidenceIds:string[]}>;status:"active"|"resolved"|"blocked";attempts:Record<string,number>;conclusion:ReturnType<typeof solvePropositions>|null};
export function createPlan(input:PlanRequest):PlanState{
 if(!input||typeof input.goal!=="string"||!input.goal.trim()||input.goal.length>240||!Array.isArray(input.checks)||input.checks.length<1||input.checks.length>8)throw Error("plan_invalid");
 const seen=new Set<string>();
 const checks=input.checks.map(c=>{if(!c||typeof c.id!=="string"||!/^[a-z][a-z0-9_]{0,47}$/.test(c.id)||seen.has(c.id)||typeof c.objective!=="string"||!Object.hasOwn(CAPABILITIES,c.objective)||!Array.isArray(c.dependsOn)||new Set(c.dependsOn).size!==c.dependsOn.length||c.dependsOn.some(d=>!seen.has(d)))throw Error("plan_dependency_invalid");seen.add(c.id);return {id:c.id,objective:c.objective,dependsOn:c.dependsOn};});
 const proof=solvePropositions([],input.query);if(proof.atoms.some(a=>!seen.has(a)))throw Error("plan_query_unbound");
 const request={goal:input.goal,checks,query:input.query};return {request,id:historicalDigest(request),results:{},attempts:{},status:"active",conclusion:null};
}
/** Versioned admission boundary for externally proposed structured plans.
 * Legacy protocol-2 command replay continues to use createPlan unchanged.
 * This validates structure and capability identity, not semantic goal coverage.
 */
export function validateCapabilityPlan(protocol:unknown,input:PlanRequest){
 if(protocol!==CAPABILITY_PROTOCOL)throw Error("capability_protocol_unsupported");
 const plan=createPlan(input);
 const capabilities=plan.request.checks.map(check=>({checkId:check.id,contract:resolveCapability(protocol,check.objective)}));
 return {protocol:CAPABILITY_PROTOCOL,plan,capabilities};
}
/** Read-only workspace projection. Never changes the versioned planner or replay. */
export function investigationWorkspace(plan:PlanState){
 const checks=plan.request.checks.map(check=>{
  const result=plan.results[check.id];
  const attempts=plan.attempts[check.id]??0;
  const waitingFor=check.dependsOn.filter(id=>!Object.hasOwn(plan.results,id));
  const state=result?"completed":attempts>=3?"exhausted":waitingFor.length?"waiting":plan.status==="active"?"ready":"blocked";
  return {id:check.id,objective:check.objective,state,attempts,waitingFor};
 });
 return {planId:plan.id,status:plan.status,completed:checks.filter(c=>c.state==="completed").length,total:checks.length,checks};
}
export function nextCheck(plan:PlanState|undefined){return plan?.status==="active"?plan.request.checks.find(c=>!Object.hasOwn(plan.results,c.id)&&(plan.attempts[c.id]??0)<3&&c.dependsOn.every(d=>Object.hasOwn(plan.results,d))):undefined;}
export function advancePlan(plan:PlanState,objective:Objective,sequence:number,decision:"match"|"difference"|"abstain",learning:LearningResult):PlanState{
 const task=nextCheck(plan);if(!task||task.objective!==objective)throw Error("plan_task_mismatch");
 const results={...plan.results},attempts={...plan.attempts,[task.id]:(plan.attempts[task.id]??0)+1};
 if(decision!=="abstain"){if(learning.freshEvidenceIds.length!==2)throw Error("plan_evidence_missing");results[task.id]={value:decision==="match",sequence,evidenceIds:learning.freshEvidenceIds};}
 const complete=plan.request.checks.every(c=>Object.hasOwn(results,c.id));
 const conclusion=complete?solvePropositions(Object.entries(results).map(([atom,r])=>r.value?{atom}:{not:{atom}}),plan.request.query):null;
 const next:PlanState={...plan,results,attempts,conclusion,status:complete?"resolved":"active"};
 if(!complete&&!nextCheck(next))next.status="blocked";return next;
}

// Closed grammar: every clause must match an approved capability.
const clauses:Record<Objective,RegExp>={deployment_alignment:/^(?:deployment alignment|deployment matches github main|deployment matches main)$/,dependency_currency:/^(?:dependency currency|next\.js is latest|next\.js version matches latest)$/,repository_default_branch:/^(?:repository default branch|repository default branch is main|default branch is main)$/,node_lts_alignment:/^(?:node lts alignment|node\.js matches active lts|node runtime matches active lts)$/};
export function compileObjective(goal:string):PlanRequest{
 if(typeof goal!=="string"||goal.length>240||!goal.trim())throw Error("objective_invalid");
 const normalized=goal.trim().toLowerCase().replace(/[?.!]$/,"").replace(/^(?:verify|check|investigate|determine whether)\s+/,"").replace(/\s+/g," ");
 const parts=normalized.split(/\s+and\s+|\s*;\s*/);
 if(parts.length<1||parts.length>8)throw Error("objective_budget");
 const checks=parts.map((part,i)=>{const objective=(Object.keys(clauses) as Objective[]).find(o=>Object.hasOwn(CAPABILITIES,o)&&clauses[o].test(part));if(!objective)throw Error("unsupported_objective_clause");return {id:"check_"+(i+1),objective,dependsOn:[]};});
 if(new Set(checks.map(c=>c.objective)).size!==checks.length)throw Error("duplicate_objective");
 const atoms=checks.map(c=>({atom:c.id}));
 return createPlan({goal,checks,query:atoms.length===1?atoms[0]:{and:atoms}}).request;
}

/** Protocol 2 admits complete supported goals from the durable command stream.
 * Keep this compiler stable for replay; future grammar versions need a new
 * protocol number. The entire goal must compile, never only a known fragment. */
export function compileCommandPlan(content:string,mode:string):PlanRequest|null {
 if(mode!=="inspect"&&mode!=="solve")return null;
 const normalized=content.trim().toLowerCase().replace(/\s+/g," ");
 // Preserve the two originally supported underscore aliases.
 const aliases:Record<string,string>={"investigate deployment_alignment":"investigate deployment alignment","investigate dependency_currency":"investigate dependency currency"};
 try{return compileObjective(aliases[normalized]??content);}catch{return null;}
}
export function classifyCommandPlan(content:string,mode:string):Objective|null {
 return compileCommandPlan(content,mode)?.checks[0]?.objective??null;
}

/** Bounded, read-only task lookup over a verified committed history window.
 * A missing task in a suffix is not evidence that it never existed. */
export function commandTaskReceipt(events:readonly ExecutiveEvent[],commandId:string,historyComplete:boolean){
 if(!/^op2?-[a-f0-9]{64}$/.test(commandId))throw Error("invalid_command_task_id");
 const latest=[...events].reverse().find(e=>e.after.investigationPlan?.commandId===commandId);
 const plan=latest?.after.investigationPlan;
 if(!plan){
  const scanned=events.find(e=>e.commandProtocol===2&&e.commandBatch?.some(c=>c.id===commandId));
  return {status:scanned?"unsupported":"not_observed",commandId,historyComplete,receipt:null} as const;
 }
 const checks=plan.request.checks.map(check=>{
  const result=plan.results[check.id];
  const event=result?events.find(e=>e.after.sequence===result.sequence&&e.after.investigationPlan?.commandId===commandId):undefined;
  // All result digests must resolve to the event bytes, when that event is
  // within the verified window. Older evidence is explicitly out of window.
  const observations=event?.observations.map(o=>({source:o.source,observedAt:o.observedAt,digest:historicalDigest(o),failure:o.failure}))??[];
  if(event&&result&&!result.evidenceIds.every(id=>observations.some(o=>o.digest===id)))throw Error("task_evidence_mismatch");
  return {id:check.id,objective:check.objective,dependsOn:check.dependsOn,attempts:plan.attempts[check.id]??0,result:result??null,
   evidence:observations,evidenceInWindow:!!event,statement:event?.after.knowledge[check.objective]?.statement??null,values:event?.after.knowledge[check.objective]?.values??null,eventDigest:event?.digest??null,learning:event?.learningResult?.kind??null};
 });
 return {status:plan.status,commandId,historyComplete,receipt:{planId:plan.id,goal:plan.request.goal,sequence:latest!.after.sequence,checks,workspace:investigationWorkspace(plan),conclusion:plan.conclusion}} as const;
}

/** Pure scheduler projection over committed plans; no new ledger format or writes.
 * A caller must still acquire the existing executive CAS before execution.
 */
export function objectiveExecutionStatus(plan:PlanState,committedSequence:number){
 if(!Number.isSafeInteger(committedSequence)||committedSequence<0)throw Error("objective_sequence_invalid");
 const workspace=investigationWorkspace(plan);
 for(const result of Object.values(plan.results)){
  if(!Number.isSafeInteger(result.sequence)||result.sequence<1||result.sequence>committedSequence)throw Error("objective_result_uncommitted");
 }
 const next=nextCheck(plan);
 return {objectiveId:plan.commandId??plan.id,planId:plan.id,revision:committedSequence,
  status:plan.status,completed:workspace.completed,total:workspace.total,
  next:next?{checkId:next.id,capability:resolveCapability(CAPABILITY_PROTOCOL,next.objective),attempt:(plan.attempts[next.id]??0)+1}:null};
}

/** Versioned acquisition boundary for future providers. Provider reliability is
 * externally assessed, never accepted as a self-reported observation property.
 * This is a validation contract, not a network adapter or execution authority.
 */
export type EvidenceProviderContractV1=Readonly<{
 protocol:1;providerId:string;source:import("./executive-model").Source;
 maxAgeMs:number;maxBytes:number;timeoutMs:number;reliability:number;
}>;
export type ProviderEvidenceV1=Readonly<{
 providerId:string;source:import("./executive-model").Source;
 observedAt:string;retrievedAt:string;provenance:string;raw:string;
}>;
export function validateProviderEvidence(contract:EvidenceProviderContractV1,evidence:ProviderEvidenceV1,nowMs:number){
 if(contract.protocol!==1||! /^[a-z][a-z0-9_-]{0,63}$/.test(contract.providerId)||
 !Number.isSafeInteger(contract.maxAgeMs)||contract.maxAgeMs<1||
 !Number.isSafeInteger(contract.maxBytes)||contract.maxBytes<1||contract.maxBytes>1048576||
 !Number.isSafeInteger(contract.timeoutMs)||contract.timeoutMs<1||contract.timeoutMs>60000||
 !Number.isFinite(contract.reliability)||contract.reliability<0||contract.reliability>1)throw Error("provider_contract_invalid");
 if(!Number.isSafeInteger(nowMs)||evidence.providerId!==contract.providerId||evidence.source!==contract.source||
 !Object.values(CAPABILITIES).some(c=>c.sources.some(s=>s===contract.source)))throw Error("provider_identity_invalid");
 const observed=Date.parse(evidence.observedAt),retrieved=Date.parse(evidence.retrievedAt);
 if(!Number.isFinite(observed)||!Number.isFinite(retrieved)||observed>retrieved||retrieved>nowMs||nowMs-observed>contract.maxAgeMs)throw Error("provider_evidence_stale");
 if(typeof evidence.raw!=="string"||!evidence.raw.length||new TextEncoder().encode(evidence.raw).length>contract.maxBytes)throw Error("provider_payload_budget");
 if(typeof evidence.provenance!=="string"||!evidence.provenance.trim()||evidence.provenance.length>2048)throw Error("provider_provenance_invalid");
 return Object.freeze({protocol:1 as const,providerId:contract.providerId,source:contract.source,observedAt:evidence.observedAt,retrievedAt:evidence.retrievedAt,provenance:evidence.provenance,raw:evidence.raw,reliability:contract.reliability,digest:historicalDigest(evidence)});
}
