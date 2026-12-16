/** Deterministic, attributable operator-command processing against the immutable
 * recovered root. Retrieval is not external verification or proof of a claim. */
import { historicalDigest } from "./historical-memory";
import type { SnapshotPayload } from "./sovereign-persist";

const MODES = ["teach","solve","inspect","challenge","build_capability","explain_change"] as const;
type Mode = typeof MODES[number];
const MAX_COMMANDS = 128;
export const MAX_COMMAND_LENGTH = 4000;
type Input = { content:string; mode:Mode };
export type CommandEvent = {
  id:string; sequence:number; previousDigest:string; createdAt:string;
  input:Input; result:{beliefIds:string[]; evidenceIds:string[]; missingEvidenceIds:string[];
    nextAction:string; externalVerification:"not_established"}; digest:string;
};
export type CommandJournal = {format:"brain-operator-cognition-v1";rootDigest:string;events:CommandEvent[]};
const record = (x:unknown): x is Record<string,unknown> => !!x && typeof x==="object" && !Array.isArray(x);
const words = (x:string) => new Set(x.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
const stringIds = (x:unknown):string[] => Array.isArray(x) ? [...new Set(x.filter((v):v is string=>typeof v==="string" && !!v))].sort() : [];
export function parseOperatorCommand(body:unknown):Input {
  if (!record(body) || !record(body.metadata) || body.metadata.operator_command!==true ||
      body.source_key!=="operator" || typeof body.content!=="string" || typeof body.metadata.command_mode!=="string" ||
      !MODES.includes(body.metadata.command_mode as Mode)) throw Error("invalid_operator_command");
  const content=body.content.trim();
  if (!content || content.length>MAX_COMMAND_LENGTH) throw Error("invalid_operator_command");
  return {content,mode:body.metadata.command_mode as Mode};
}
export function emptyCommands(rootDigest:string):CommandJournal {
  if (!/^[a-f0-9]{64}$/.test(rootDigest)) throw Error("invalid_command_root");
  return {format:"brain-operator-cognition-v1",rootDigest,events:[]};
}
export function commandId(rootDigest:string,input:Input):string {
  return "op-"+historicalDigest({rootDigest,input});
}
export function nextCommand(root:SnapshotPayload,journal:CommandJournal,input:Input,createdAt:string):CommandEvent {
  if (journal.events.length>=MAX_COMMANDS || !Number.isFinite(Date.parse(createdAt)) ||
      new Date(createdAt).toISOString()!==createdAt || (journal.events.at(-1)?.createdAt ?? "")>createdAt) throw Error("command_capacity_or_clock");
  if (!input.content || input.content.length>MAX_COMMAND_LENGTH || input.content!==input.content.trim() || !MODES.includes(input.mode)) throw Error("invalid_operator_command");
  const id=commandId(journal.rootDigest,input);
  if (journal.events.some(e=>e.id===id)) throw Error("duplicate_operator_command");
  const query=words(input.content);
  const matched=root.beliefs.filter(record).flatMap(b=>{
    if(typeof b.id!=="string" || typeof b.statement!=="string") return [];
    const score=[...words(b.statement)].filter(w=>query.has(w)).length;
    return score ? [{id:b.id,score,evidence:stringIds(b.evidence_ids)}] : [];
  }).sort((a,b)=>b.score-a.score || (a.id<b.id?-1:a.id>b.id?1:0)).slice(0,5);
  const known=new Set(root.evidence.filter(record).map(e=>e.id).filter((v):v is string=>typeof v==="string"));
  const referenced=[...new Set(matched.flatMap(b=>b.evidence))].sort();
  const instructions:Record<Mode,string>={
    teach:"Retain the attributed operator statement; seek corroboration before revising beliefs.",
    solve:"Compare the retrieved records, identify missing facts, and obtain evidence before asserting a solution.",
    inspect:"Inspect the matched historical records and their existing evidence links.",
    challenge:"Investigate the challenge against the linked evidence; do not change confidence without verification.",
    build_capability:"Record the requested capability and identify evidence and implementation requirements before claiming completion.",
    explain_change:"Compare the relevant historical records; do not infer an unrecorded change."
  };
  const event={id,sequence:journal.events.length+1,previousDigest:journal.events.at(-1)?.digest ?? journal.rootDigest,createdAt,input,
    result:{beliefIds:matched.map(b=>b.id),evidenceIds:referenced.filter(v=>known.has(v)),missingEvidenceIds:referenced.filter(v=>!known.has(v)),
      nextAction:instructions[input.mode],externalVerification:"not_established" as const}};
  return {...event,digest:historicalDigest(event)};
}
export function verifyCommands(value:unknown,root:SnapshotPayload,digest:string):CommandJournal {
  const journal=emptyCommands(digest);
  if(!record(value)||value.format!==journal.format||value.rootDigest!==digest||!Array.isArray(value.events)||value.events.length>MAX_COMMANDS) throw Error("invalid_command_journal");
  for(const event of value.events) {
    if(!record(event)||!record(event.input)||typeof event.input.content!=="string"||typeof event.input.mode!=="string"||typeof event.createdAt!=="string") throw Error("invalid_command_event");
    const expected=nextCommand(root,journal,{content:event.input.content,mode:event.input.mode as Mode},event.createdAt);
    if(historicalDigest(event)!==historicalDigest(expected)) throw Error("invalid_command_chain");
    journal.events.push(expected);
  }
  if(historicalDigest(value)!==historicalDigest(journal)) throw Error("invalid_command_envelope");
  return journal;
}
export function commandSignal(e:CommandEvent) {
  return {id:e.id,source_id:"operator",content:e.input.content,created_at:e.createdAt,
    attention_score:1, metadata:{operator_command:true,command_mode:e.input.mode,content:e.input.content,
      processing_kind:"evidence_linked_investigation",external_verification:e.result.externalVerification,
      retrieved_belief_ids:e.result.beliefIds,retrieved_evidence_ids:e.result.evidenceIds,
      missing_evidence_ids:e.result.missingEvidenceIds,next_action:e.result.nextAction,receipt_digest:e.digest}};
}
