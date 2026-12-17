/** Evidence-bounded executive. Its first empirical domains are deliberately
 * narrow; source-specific observations are not general intelligence. */
import { historicalDigest } from "./historical-memory";
import { planCommandBatch, type CommandReference } from "./executive-command";
export const OBJECTIVES=["deployment_alignment","dependency_currency"] as const;
export type Objective=typeof OBJECTIVES[number];
export type Trigger="scheduled"|"operator";
export type Source="deployment_metadata"|"github_main"|"installed_next"|"npm_next_tags";
export const MAX_OBSERVATION_BYTES=32768;
const SHA=/^[a-f0-9]{40}$/;
const VERSION=/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const DIGEST=/^[a-f0-9]{64}$/;
const record=(x:unknown):x is Record<string,unknown>=>x!==null&&typeof x==="object"&&!Array.isArray(x);
const iso=(x:unknown):x is string=>typeof x==="string"&&Number.isFinite(Date.parse(x))&&new Date(x).toISOString()===x;
export type Observation={source:Source;observedAt:string;raw:string|null;failure:"unavailable"|"invalid_payload"|null};
export type Knowledge={objective:Objective;revision:number;verdict:"match"|"difference";statement:string;values:[string,string];evidenceIds:string[];observedAt:string;supersedes:string|null;digest:string};
export type ExecutiveState={format:"brain-executive-state-v1";rootDigest:string;sequence:number;completed:number;lastScheduledDay:string|null;lastOperatorHour:string|null;attempts:Partial<Record<Objective,string>>;knowledge:Partial<Record<Objective,Knowledge>>;commandCursor?:number};
export type ExecutiveEvent={format:"brain-executive-event-v1";rootDigest:string;previousDigest:string|null;trigger:Trigger;objective:Objective;startedAt:string;completedAt:string;observations:Observation[];hypotheses:[string,string];decision:"match"|"difference"|"abstain";revision:Knowledge|null;before:ExecutiveState;after:ExecutiveState;digest:string;commandBatch?:CommandReference[]};
export const SOURCES:Record<Objective,readonly [Source,Source]>={deployment_alignment:["deployment_metadata","github_main"],dependency_currency:["installed_next","npm_next_tags"]};
export function isObjective(x:unknown):x is Objective {return typeof x==="string"&&OBJECTIVES.includes(x as Objective);}
export function initialExecutive(rootDigest:string):ExecutiveState {
  if(!DIGEST.test(rootDigest))throw Error("executive_root_invalid");
  return {format:"brain-executive-state-v1",rootDigest,sequence:0,completed:0,lastScheduledDay:null,lastOperatorHour:null,attempts:{},knowledge:{}};
}
export function selectInvestigation(state:ExecutiveState):Objective {
  return [...OBJECTIVES].sort((a,b)=>(state.attempts[a]??"").localeCompare(state.attempts[b]??"")||OBJECTIVES.indexOf(a)-OBJECTIVES.indexOf(b))[0];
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
  }
  return typeof value==="string"&&(o.source==="github_main"||o.source==="deployment_metadata"?SHA:VERSION).test(value)?value:null;
}
const questions:Record<Objective,[string,string]>={
  deployment_alignment:["This deployment reports the same commit as GitHub main.","This deployment reports a different commit from GitHub main."],
  dependency_currency:["Installed Next.js equals the registry latest tag.","Installed Next.js differs from the registry latest tag."]
};
export function buildExecutiveEvent(before:ExecutiveState,previousDigest:string|null,trigger:Trigger,objective:Objective,startedAt:string,completedAt:string,observations:Observation[],commandBatch?:CommandReference[]):ExecutiveEvent {
  if(!isObjective(objective)||!["scheduled","operator"].includes(trigger)||!iso(startedAt)||!iso(completedAt)||completedAt<startedAt||
    Date.parse(completedAt)-Date.parse(startedAt)>120000||!canRun(before,trigger,startedAt)||
    (before.sequence===0?previousDigest!==null:typeof previousDigest!=="string"||!DIGEST.test(previousDigest)))throw Error("executive_transition_invalid");
  const commandPlan=commandBatch?planCommandBatch(before.commandCursor??0,commandBatch):null;
  if(commandBatch&&commandBatch.length===0)throw Error("empty_command_batch");
  if((trigger==="scheduled"||commandPlan)&&objective!==(commandPlan?.objective??selectInvestigation(before)))throw Error("executive_schedule_selection_invalid");
  if(Object.values(before.attempts).some(at=>at>startedAt))throw Error("executive_clock_rollback");
  const expected=SOURCES[objective];
  if(observations.length!==2||observations.some((o,i)=>o.source!==expected[i]||!iso(o.observedAt)||o.observedAt<startedAt||o.observedAt>completedAt||
    ![null,"unavailable","invalid_payload"].includes(o.failure)||
    (o.raw!==null&&(typeof o.raw!=="string"||Buffer.byteLength(o.raw)>MAX_OBSERVATION_BYTES))||
    (o.failure===null?observationValue(o)===null:o.raw!==null)))throw Error("executive_observations_invalid");
  const a=observationValue(observations[0]),b=observationValue(observations[1]);
  const decision:ExecutiveEvent["decision"]=a===null||b===null?"abstain":a===b?"match":"difference";
  const old=before.knowledge[objective];
  let revision:Knowledge|null=null;
  if(decision!=="abstain"&&a!==null&&b!==null) {
    const candidate:Omit<Knowledge,"digest">={objective,revision:(old?.revision??0)+1,verdict:decision,
      statement:questions[objective][decision==="match"?0:1],values:[a,b] as [string,string],
      evidenceIds:observations.map(o=>historicalDigest(o)),observedAt:completedAt,supersedes:old?.digest??null};
    revision={...candidate,digest:historicalDigest(candidate)};
  }
  const after:ExecutiveState={...before,sequence:before.sequence+1,completed:before.completed+(revision?1:0),
    lastScheduledDay:trigger==="scheduled"?startedAt.slice(0,10):before.lastScheduledDay,
    lastOperatorHour:trigger==="operator"?startedAt.slice(0,13):before.lastOperatorHour,
    attempts:{...before.attempts,[objective]:completedAt},
    knowledge:{...before.knowledge,...(revision?{[objective]:revision}:{})},...(commandPlan?{commandCursor:commandPlan.cursor}:{})};
  if(!Number.isSafeInteger(after.sequence))throw Error("executive_sequence_overflow");
  const event:Omit<ExecutiveEvent,"digest">={format:"brain-executive-event-v1",rootDigest:before.rootDigest,previousDigest,trigger,objective,startedAt,completedAt,
    observations,hypotheses:questions[objective],decision,revision,before,after,...(commandBatch?{commandBatch}:{})};
  return {...event,digest:historicalDigest(event)};
}
export function verifyExecutiveEvent(value:unknown,rootDigest:string):ExecutiveEvent {
  if(!record(value)||!record(value.before)||value.rootDigest!==rootDigest||value.before.rootDigest!==rootDigest||
    !Array.isArray(value.observations)||!isObjective(value.objective))throw Error("executive_event_invalid");
  const e=value as unknown as ExecutiveEvent;
  const rebuilt=buildExecutiveEvent(e.before,e.previousDigest,e.trigger,e.objective,e.startedAt,e.completedAt,e.observations,e.commandBatch);
  if(historicalDigest(value)!==historicalDigest(rebuilt))throw Error("executive_event_tampered");
  return rebuilt;
}
export function verifyExecutiveLink(event:ExecutiveEvent,prior:ExecutiveEvent|null) {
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
