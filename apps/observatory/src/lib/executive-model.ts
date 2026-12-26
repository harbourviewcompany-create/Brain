/** Evidence-bounded executive. Its first empirical domains are deliberately
 * narrow; source-specific observations are not general intelligence. */
import { verifyTransactionBinding, type TransactionBinding } from "./executive-transactions";
import { historicalDigest } from "./historical-memory";
import type { UnifiedMemory } from "./unified-memory";
import {validateCapabilityPlan,nextCheck,advancePlan,compileCommandPlan,classifyCommandPlan,type PlanRequest,type PlanState} from "./investigation-planner";
import { advanceWorkspace, compareObservedValues, type CognitiveWorkspace, type ReasoningReceipt, type WorkspaceSlot } from "./cognitive-workspace";
import { planCommandBatch, type CommandReference } from "./executive-command";
export const CORE_OBJECTIVES=["deployment_alignment","dependency_currency"] as const;
export const OBJECTIVES=[...CORE_OBJECTIVES,"repository_default_branch","node_lts_alignment"] as const;
export type Objective=typeof OBJECTIVES[number];
export type Trigger="scheduled"|"operator";
export type Source="deployment_metadata"|"github_main"|"installed_next"|"npm_next_tags"|"expected_default_branch"|"github_repository"|"installed_node"|"node_release_schedule";
export const MAX_OBSERVATION_BYTES=32768;
const SHA=/^[a-f0-9]{40}$/;
const VERSION=/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const DIGEST=/^[a-f0-9]{64}$/;
const record=(x:unknown):x is Record<string,unknown>=>x!==null&&typeof x==="object"&&!Array.isArray(x);
const iso=(x:unknown):x is string=>typeof x==="string"&&Number.isFinite(Date.parse(x))&&new Date(x).toISOString()===x;
export type Observation={source:Source;observedAt:string;raw:string|null;failure:"unavailable"|"invalid_payload"|null};
export type Knowledge={objective:Objective;revision:number;verdict:"match"|"difference";statement:string;values:[string,string];evidenceIds:string[];observedAt:string;supersedes:string|null;digest:string};
export type ExecutiveState={format:"brain-executive-state-v1";rootDigest:string;sequence:number;completed:number;lastScheduledDay:string|null;lastOperatorHour:string|null;attempts:Partial<Record<Objective,string>>;knowledge:Partial<Record<Objective,Knowledge>>;commandCursor?:number;workspace?:CognitiveWorkspace;investigationPlan?:PlanState;objectivePlans?:Record<string,PlanState>};
export type ExecutiveEvent={format:"brain-executive-event-v1";rootDigest:string;previousDigest:string|null;trigger:Trigger;objective:Objective;startedAt:string;completedAt:string;observations:Observation[];hypotheses:[string,string];decision:"match"|"difference"|"abstain";revision:Knowledge|null;before:ExecutiveState;after:ExecutiveState;digest:string;commandBatch?:CommandReference[];memoryContext?:MemoryContext;learningResult?:LearningResult;workspaceProtocol?:1;reasoning?:ReasoningReceipt;evictedAttention?:WorkspaceSlot[];planRequest?:PlanRequest;planProtocol?:1;commandProtocol?:2;objectiveBinding?:string;transaction?:TransactionBinding};
/** Frozen protocol-1 capability semantics; new semantics require a new replay protocol. */
export const CAPABILITY_PROTOCOL=1 as const;
export const CAPABILITIES: Readonly<Record<Objective,{readonly sources:readonly [Source,Source];readonly hypotheses:readonly [string,string];readonly memoryRelevance:RegExp}>>=Object.freeze({
  deployment_alignment:Object.freeze({sources:Object.freeze(["deployment_metadata","github_main"] as const),memoryRelevance:/\b(deploy(?:ment|ed)?|commit|github|runtime|repository)\b/i,hypotheses:Object.freeze(["This deployment reports the same commit as GitHub main.","This deployment reports a different commit from GitHub main."] as const)}),
  dependency_currency:Object.freeze({sources:Object.freeze(["installed_next","npm_next_tags"] as const),memoryRelevance:/\b(dependenc(?:y|ies)|next(?:\.js)?|version|package|registry)\b/i,hypotheses:Object.freeze(["Installed Next.js equals the registry latest tag.","Installed Next.js differs from the registry latest tag."] as const)}),
  repository_default_branch:Object.freeze({sources:Object.freeze(["expected_default_branch","github_repository"] as const),memoryRelevance:/\b(repository|branch|github)\b/i,hypotheses:Object.freeze(["The repository default branch equals the expected main branch.","The repository default branch differs from the expected main branch."] as const)}),
  node_lts_alignment:Object.freeze({sources:Object.freeze(["installed_node","node_release_schedule"] as const),memoryRelevance:/\b(node(?:\.js)?|lts|runtime)\b/i,hypotheses:Object.freeze(["The running Node.js major equals the newest active LTS major in the release schedule.","The running Node.js major differs from the newest active LTS major in the release schedule."] as const)})
});
export const SOURCES:Record<Objective,readonly [Source,Source]>={deployment_alignment:CAPABILITIES.deployment_alignment.sources,dependency_currency:CAPABILITIES.dependency_currency.sources,repository_default_branch:CAPABILITIES.repository_default_branch.sources,node_lts_alignment:CAPABILITIES.node_lts_alignment.sources};
/** Serializable discovery contract for the frozen empirical protocol.
 * Discovery is not authorization to execute or evidence of provider liveness.
 * New capability semantics require an explicit protocol and replay migration.
 */
export type CapabilityContractV1=Readonly<{
  protocol:typeof CAPABILITY_PROTOCOL;
  objective:Objective;
  sources:readonly [Source,Source];
  hypotheses:readonly [string,string];
  minimumEvidence:2;
  resultKind:"binary_comparison";
}>;
export function resolveCapability(protocol:unknown,objective:unknown):CapabilityContractV1 {
  if(protocol!==CAPABILITY_PROTOCOL)throw Error("capability_protocol_unsupported");
  if(typeof objective!=="string"||!Object.hasOwn(CAPABILITIES,objective))throw Error("capability_unknown");
  const id=objective as Objective;
  const definition=CAPABILITIES[id];
  return Object.freeze({protocol:CAPABILITY_PROTOCOL,objective:id,sources:definition.sources,hypotheses:definition.hypotheses,minimumEvidence:2,resultKind:"binary_comparison"});
}
export function discoverCapabilities(protocol:unknown):readonly CapabilityContractV1[] {
  if(protocol!==CAPABILITY_PROTOCOL)throw Error("capability_protocol_unsupported");
  return Object.freeze(OBJECTIVES.map(objective=>resolveCapability(protocol,objective)));
}
export function isObjective(x:unknown):x is Objective {return typeof x==="string"&&Object.hasOwn(CAPABILITIES,x);}
export function initialExecutive(rootDigest:string):ExecutiveState {
  if(!DIGEST.test(rootDigest))throw Error("executive_root_invalid");
  return {format:"brain-executive-state-v1",rootDigest,sequence:0,completed:0,lastScheduledDay:null,lastOperatorHour:null,attempts:{},knowledge:{}};
}
export function selectInvestigation(state:ExecutiveState):Objective {
  return [...CORE_OBJECTIVES].sort((a,b)=>(state.attempts[a]??"").localeCompare(state.attempts[b]??"")||OBJECTIVES.indexOf(a)-OBJECTIVES.indexOf(b))[0];
}
/** Historical matches are retrieval context, never votes for factual claims. */
export type MemoryReference={kind:"belief"|"evidence"|"curiosity"|"contradiction";digest:string};
export type ObjectiveMemory={priorDigest:string|null;priorInWindow:boolean;references:MemoryReference[];unresolvedReferences:number};
export type MemoryContext={format:"brain-memory-context-v1"|"brain-memory-context-v2";rootDigest:string;canonicalRootDigest:string;headDigest:string|null;headSequence:number;graphDigest:string;historyComplete:boolean;objectives:Record<Objective,ObjectiveMemory>};
export type LearningResult={kind:"new_knowledge"|"changed_knowledge"|"confirmed_unchanged"|"insufficient_evidence";priorDigest:string|null;freshEvidenceIds:string[]};
const memoryKinds=["belief","evidence","curiosity","contradiction"] as const;
export function prepareMemoryContext(graph:UnifiedMemory,before:ExecutiveState,previousDigest:string|null,extended=false):MemoryContext{
  if(graph.rawRootDigest!==before.rootDigest||graph.headDigest!==previousDigest||graph.headSequence!==before.sequence)throw Error("memory_context_stale");
  const objectives={} as Record<Objective,ObjectiveMemory>;
  for(const o of extended?OBJECTIVES:CORE_OBJECTIVES){
    const prior=before.knowledge[o]?.digest??null;
    const matches=graph.nodes.filter(n=>n.authority==="historical"&&memoryKinds.includes(n.kind as MemoryReference["kind"])&&CAPABILITIES[o].memoryRelevance.test(n.label))
      .sort((a,b)=>a.sourceDigest.localeCompare(b.sourceDigest)||a.kind.localeCompare(b.kind));
    const unique=new Map<string,MemoryReference>();
    for(const n of matches){const k=n.kind+":"+n.sourceDigest;if(!unique.has(k))unique.set(k,{kind:n.kind as MemoryReference["kind"],digest:n.sourceDigest});}
    const references=[...unique.values()].slice(0,8);
    const unresolved=new Set(graph.issues.map(i=>i.nodeId));
    objectives[o]={priorDigest:prior,priorInWindow:prior!==null&&graph.nodes.some(n=>n.kind==="revision"&&n.authority==="executive"&&n.sourceDigest===prior),references,
      unresolvedReferences:references.filter(r=>matches.some(n=>n.kind===r.kind&&n.sourceDigest===r.digest&&unresolved.has(n.id))).length};
  }
  return {format:extended?"brain-memory-context-v2":"brain-memory-context-v1",rootDigest:before.rootDigest,canonicalRootDigest:graph.canonicalRootDigest,headDigest:previousDigest,
    headSequence:before.sequence,graphDigest:historicalDigest(graph),historyComplete:graph.historyComplete,objectives};
}
export function validateMemoryContext(value:MemoryContext,before:ExecutiveState,previousDigest:string|null):MemoryContext{
  if(!record(value)||(value.format!=="brain-memory-context-v1"&&value.format!=="brain-memory-context-v2")||value.rootDigest!==before.rootDigest||
    value.headDigest!==previousDigest||value.headSequence!==before.sequence||!DIGEST.test(value.canonicalRootDigest)||!DIGEST.test(value.graphDigest)||
    typeof value.historyComplete!=="boolean"||!record(value.objectives))throw Error("memory_context_invalid");
  const objectives={} as Record<Objective,ObjectiveMemory>;
  for(const o of value.format==="brain-memory-context-v2"?OBJECTIVES:CORE_OBJECTIVES){
    const v=value.objectives[o],prior=before.knowledge[o]?.digest??null;
    if(!record(v)||v.priorDigest!==prior||typeof v.priorInWindow!=="boolean"||(prior===null&&v.priorInWindow)||
      !Array.isArray(v.references)||v.references.length>8||!Number.isSafeInteger(v.unresolvedReferences)||v.unresolvedReferences<0||v.unresolvedReferences>v.references.length)
      throw Error("memory_objective_invalid");
    const refs=v.references.map(r=>{
      if(!record(r)||!memoryKinds.includes(r.kind)||typeof r.digest!=="string"||!DIGEST.test(r.digest))throw Error("memory_reference_invalid");
      return {kind:r.kind,digest:r.digest};
    });
    const keys=refs.map(r=>r.digest+":"+r.kind);
    if(new Set(keys).size!==keys.length||keys.some((k,i)=>i>0&&keys[i-1].localeCompare(k)>0))throw Error("memory_reference_order");
    objectives[o]={priorDigest:prior,priorInWindow:v.priorInWindow,references:refs,unresolvedReferences:v.unresolvedReferences};
  }
  const normalized:MemoryContext={format:value.format,rootDigest:before.rootDigest,canonicalRootDigest:value.canonicalRootDigest,headDigest:previousDigest,
    headSequence:before.sequence,graphDigest:value.graphDigest,historyComplete:value.historyComplete,objectives};
  if(historicalDigest(value)!==historicalDigest(normalized))throw Error("memory_context_shape");
  return normalized;
}
/** Never starve an objective: unattempted and substantially older work wins.
 * Among similarly recent work, missing knowledge or explicit historical gaps
 * make a useful next investigation. Operator selection remains authoritative. */
export function selectMemoryInvestigation(state:ExecutiveState,context:MemoryContext):Objective{
  const oldest=selectInvestigation(state),other=CORE_OBJECTIVES.find(o=>o!==oldest)!;
  const a=state.attempts[oldest],b=state.attempts[other];
  if(!a||!b||Date.parse(b)-Date.parse(a)>=86400000)return oldest;
  const priority=(o:Objective)=>(state.knowledge[o]?0:16)+context.objectives[o].unresolvedReferences;
  return priority(other)>priority(oldest)?other:oldest;
}
export function canRun(state:ExecutiveState,trigger:Trigger,at:string):boolean {
  if(!iso(at))throw Error("executive_clock_invalid");
  return trigger==="scheduled"?state.lastScheduledDay!==at.slice(0,10):state.lastOperatorHour!==at.slice(0,13);
}
/** Source-specific extraction; raw bytes are retained for deterministic replay.
 * Invalid/absent observations never vote for a hypothesis. */
export function observationValue(o:Observation):string|null {
  if(o.failure!==null||o.raw===null||Buffer.byteLength(o.raw)>MAX_OBSERVATION_BYTES)return null;
  let parsed:unknown;
  try{parsed=JSON.parse(o.raw);}catch{return null;}
  if(!record(parsed))return null;
  let value:unknown;
  switch(o.source){
    case "deployment_metadata": value=parsed.commit; break;
    case "github_main": {
      if(parsed.ref!=="refs/heads/main"||!record(parsed.object)||parsed.object.type!=="commit")return null;
      value=parsed.object.sha;break;
    }
    case "installed_next":if(parsed.name!=="next")return null;value=parsed.version;break;
    case "npm_next_tags":value=parsed.latest;break;
    case "expected_default_branch":return parsed.branch==="main"?"main":null;
    case "github_repository":return typeof parsed.full_name==="string"&&parsed.full_name.toLowerCase()==="harbourviewcompany-create/brain"&&typeof parsed.default_branch==="string"&&/^[A-Za-z0-9_./-]{1,128}$/.test(parsed.default_branch)?parsed.default_branch:null;
    case "installed_node":return typeof parsed.version==="string"&&/^\d+\.\d+\.\d+$/.test(parsed.version)?parsed.version.split(".")[0]:null;
    case "node_release_schedule":{
      const date=o.observedAt.slice(0,10);const day=(v:unknown):v is string=>typeof v==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(v);
      const active=Object.entries(parsed).filter(([key,v])=>/^v[1-9]\d{0,2}$/.test(key)&&record(v)&&day(v.lts)&&day(v.maintenance)&&v.lts<=date&&date<v.maintenance).map(([key])=>Number(key.slice(1)));
      return active.length?String(Math.max(...active)):null;
    }
  }
  return typeof value==="string"&&(o.source==="github_main"||o.source==="deployment_metadata"?SHA:VERSION).test(value)?value:null;
}
const questions:Record<Objective,[string,string]>={deployment_alignment:[...CAPABILITIES.deployment_alignment.hypotheses],dependency_currency:[...CAPABILITIES.dependency_currency.hypotheses],repository_default_branch:[...CAPABILITIES.repository_default_branch.hypotheses],node_lts_alignment:[...CAPABILITIES.node_lts_alignment.hypotheses]};
export function buildExecutiveEvent(before:ExecutiveState,previousDigest:string|null,trigger:Trigger,objective:Objective,startedAt:string,completedAt:string,observations:Observation[],commandBatch?:CommandReference[],memoryContext?:MemoryContext,workspaceProtocol?:1,planRequest?:PlanRequest,planProtocol?:1,commandProtocol?:2,objectiveBinding?:string,transaction?:TransactionBinding):ExecutiveEvent {
  if(transaction!==undefined)verifyTransactionBinding(transaction);
  if(!isObjective(objective)||!["scheduled","operator"].includes(trigger)||!iso(startedAt)||!iso(completedAt)||completedAt<startedAt||
    Date.parse(completedAt)-Date.parse(startedAt)>120000||!canRun(before,trigger,startedAt)||
    (before.sequence===0?previousDigest!==null:typeof previousDigest!=="string"||!DIGEST.test(previousDigest)))throw Error("executive_transition_invalid");
  if(commandProtocol!==undefined&&(commandProtocol!==2||planProtocol!==1))throw Error("command_protocol_invalid");
  const commandPlan=commandBatch?planCommandBatch(before.commandCursor??0,commandBatch,commandProtocol===2?classifyCommandPlan:undefined):null;
  if(commandProtocol===2&&commandBatch&&(planRequest||before.investigationPlan?.status==="active"))throw Error("command_plan_overlap");
  const selected=commandProtocol===2?commandPlan?.selected:null;
  const commandRequest=selected?compileCommandPlan(selected.content,selected.mode):null;
  if(selected&&!commandRequest)throw Error("command_plan_unavailable");
  if(commandBatch&&commandBatch.length===0)throw Error("empty_command_batch");
  const context=memoryContext===undefined?undefined:validateMemoryContext(memoryContext,before,previousDigest);
  if((workspaceProtocol!==undefined&&workspaceProtocol!==1)||(before.workspace&&workspaceProtocol!==1)||(workspaceProtocol===1&&!context))throw Error("workspace_protocol_invalid");
  if((planProtocol!==undefined&&planProtocol!==1)||(before.investigationPlan&&planProtocol!==1)||(planRequest&&planProtocol!==1)||(planProtocol===1&&workspaceProtocol!==1))throw Error("plan_protocol_invalid");
  if(planRequest&&objectiveBinding===undefined&&before.investigationPlan?.status==="active")throw Error("plan_already_active");
  if(objectiveBinding!==undefined&&(!/^[a-f0-9]{64}$/.test(objectiveBinding)||commandBatch||planProtocol!==1))throw Error("objective_binding_invalid");
  if(before.objectivePlans&&objectiveBinding===undefined)throw Error("objective_protocol_downgrade");
  const existingBound=objectiveBinding?before.objectivePlans?.[objectiveBinding]:undefined;
  if(objectiveBinding&&((!!existingBound===!!planRequest)||(!existingBound&&Object.keys(before.objectivePlans??{}).length>=64)))throw Error("objective_plan_admission_invalid");
  if(objectiveBinding&&existingBound?.status!=="active"&&existingBound)throw Error("objective_plan_terminal");
  const activePlan=objectiveBinding?(existingBound??{...validateCapabilityPlan(CAPABILITY_PROTOCOL,planRequest!).plan,commandId:objectiveBinding}):planRequest?validateCapabilityPlan(CAPABILITY_PROTOCOL,planRequest).plan:commandRequest&&selected?{...validateCapabilityPlan(CAPABILITY_PROTOCOL,commandRequest).plan,commandId:selected.id}:before.investigationPlan;
  const task=nextCheck(activePlan);
  if(!CORE_OBJECTIVES.some(o=>o===objective)&&context?.format!=="brain-memory-context-v2")throw Error("extended_context_required");
  if(task&&objective!==task.objective)throw Error("plan_task_mismatch");
  const autonomous=task?.objective??(context?selectMemoryInvestigation(before,context):selectInvestigation(before));
  if((trigger==="scheduled"||commandPlan)&&objective!==(commandPlan?.objective??autonomous))throw Error("executive_schedule_selection_invalid");
  if(Object.values(before.attempts).some(at=>at>startedAt))throw Error("executive_clock_rollback");
  const expected=SOURCES[objective];
  if(observations.length!==2||observations.some((o,i)=>o.source!==expected[i]||!iso(o.observedAt)||o.observedAt<startedAt||o.observedAt>completedAt||
    ![null,"unavailable","invalid_payload"].includes(o.failure)||
    (o.raw!==null&&(typeof o.raw!=="string"||Buffer.byteLength(o.raw)>MAX_OBSERVATION_BYTES))||
    (o.failure===null?observationValue(o)===null:o.raw!==null)))throw Error("executive_observations_invalid");
  const a=observationValue(observations[0]),b=observationValue(observations[1]);
  const reasoning=workspaceProtocol===1?compareObservedValues([a,b],[historicalDigest(observations[0]),historicalDigest(observations[1])]):undefined;
  const decision:ExecutiveEvent["decision"]=reasoning?(reasoning.result.verdict==="entailed"?"match":reasoning.result.verdict==="contradicted"?"difference":"abstain"):a===null||b===null?"abstain":a===b?"match":"difference";
  const old=before.knowledge[objective];
  let revision:Knowledge|null=null;
  const unchanged=!!old&&old.verdict===decision&&old.values[0]===a&&old.values[1]===b;
  // Legacy events keep their original replay semantics. Memory-aware events
  // record fresh corroboration without inventing another knowledge revision.
  const learningResult:LearningResult|undefined=context?{kind:decision==="abstain"?"insufficient_evidence":!old?"new_knowledge":unchanged?"confirmed_unchanged":"changed_knowledge",
    priorDigest:old?.digest??null,freshEvidenceIds:observations.filter(o=>observationValue(o)!==null).map(historicalDigest)}:undefined;
  if(decision!=="abstain"&&a!==null&&b!==null&&(!context||!unchanged)) {
    const candidate:Omit<Knowledge,"digest">={objective,revision:(old?.revision??0)+1,verdict:decision,
      statement:questions[objective][decision==="match"?0:1],values:[a,b] as [string,string],
      evidenceIds:observations.map(o=>historicalDigest(o)),observedAt:completedAt,supersedes:old?.digest??null};
    revision={...candidate,digest:historicalDigest(candidate)};
  }
  const workspace=workspaceProtocol===1&&context&&learningResult?advanceWorkspace(before.workspace,before.sequence+1,objective,context,learningResult,revision?.digest??old?.digest??null,observations.map(historicalDigest)):undefined;
  const after:ExecutiveState={...before,sequence:before.sequence+1,completed:before.completed+(context?(decision==="abstain"?0:1):(revision?1:0)),
    lastScheduledDay:trigger==="scheduled"?startedAt.slice(0,10):before.lastScheduledDay,
    lastOperatorHour:trigger==="operator"?startedAt.slice(0,13):before.lastOperatorHour,
    attempts:{...before.attempts,[objective]:completedAt},
    knowledge:{...before.knowledge,...(revision?{[objective]:revision}:{})},...(commandPlan?{commandCursor:commandPlan.cursor}:{}),...(workspace?{workspace:workspace.state}:{}),...(activePlan?{investigationPlan:task&&learningResult?advancePlan(activePlan,objective,before.sequence+1,decision,learningResult):activePlan}:{})};
  if(objectiveBinding&&after.investigationPlan)after.objectivePlans={...before.objectivePlans,[objectiveBinding]:after.investigationPlan};
  if(!Number.isSafeInteger(after.sequence))throw Error("executive_sequence_overflow");
  const event:Omit<ExecutiveEvent,"digest">={format:"brain-executive-event-v1",rootDigest:before.rootDigest,previousDigest,trigger,objective,startedAt,completedAt,
    observations,hypotheses:questions[objective],decision,revision,before,after,...(commandBatch?{commandBatch}:{}),...(context?{memoryContext:context,learningResult}:{}),...(workspace?{workspaceProtocol:1 as const,reasoning,evictedAttention:workspace.evicted}:{}),...(planProtocol===1?{planProtocol:1 as const,...(planRequest?{planRequest}:{})}:{}),...(commandProtocol===2?{commandProtocol:2 as const}:{}),...(objectiveBinding?{objectiveBinding}:{}),...(transaction?{transaction}:{})};
  return {...event,digest:historicalDigest(event)};
}
export function verifyExecutiveEvent(value:unknown,rootDigest:string):ExecutiveEvent {
  if(!record(value)||!record(value.before)||value.rootDigest!==rootDigest||value.before.rootDigest!==rootDigest||
    !Array.isArray(value.observations)||!isObjective(value.objective))throw Error("executive_event_invalid");
  const e=value as unknown as ExecutiveEvent;
  const rebuilt=buildExecutiveEvent(e.before,e.previousDigest,e.trigger,e.objective,e.startedAt,e.completedAt,e.observations,e.commandBatch,e.memoryContext,e.workspaceProtocol,e.planRequest,e.planProtocol,e.commandProtocol,e.objectiveBinding,e.transaction);
  if(historicalDigest(value)!==historicalDigest(rebuilt))throw Error("executive_event_tampered");
  return rebuilt;
}
export function verifyExecutiveLink(event:ExecutiveEvent,prior:ExecutiveEvent|null) {
  if(prior?.commandProtocol===2&&event.commandProtocol!==2)throw Error("command_protocol_downgrade");
  if(event.previousDigest!==(prior?.digest??null)||historicalDigest(event.before)!==historicalDigest(prior?.after??initialExecutive(event.rootDigest)))throw Error("executive_history_link_invalid");
}

/** Explicit runtime cutover configuration. Unknown modes fail closed. */
export const anchoredKeys=["BRAIN_ANCHORED_LEGACY_HEAD","BRAIN_ANCHORED_CHECKPOINT_PUBLIC_KEY",
  "BRAIN_ANCHORED_CHECKPOINT_ENDPOINT","BRAIN_ANCHORED_CHECKPOINT_CREDENTIAL",
  "BRAIN_ANCHORED_AUTHORITY_HEAD","BRAIN_ANCHORED_AUTHORITY_HISTORY","BRAIN_ANCHORED_GOVERNANCE_PUBLIC_KEY",
  "BRAIN_ANCHORED_WITNESS_PUBLIC_KEY","BRAIN_ANCHORED_ACQUISITION_ENDPOINT","BRAIN_ANCHORED_ACQUISITION_CREDENTIAL"] as const;
export function executiveMode(env:Record<string,string|undefined>=process.env):"legacy"|"anchored"{
  const mode=env.BRAIN_EXECUTIVE_MODE??"legacy";
  if(mode!=="legacy"&&mode!=="anchored")throw Error("executive_mode_invalid");
  return mode;
}
export function executiveActivationReadiness(env:Record<string,string|undefined>=process.env){
  const missing=anchoredKeys.filter(k=>!env[k]?.trim());
  return {mode:executiveMode(env),missing_configuration:missing,configured:missing.length===0,
    live_provider_verified:false,production_enabled:env.VERCEL_ENV==="production"&&env.BRAIN_EXECUTIVE_MODE==="anchored"};
}
