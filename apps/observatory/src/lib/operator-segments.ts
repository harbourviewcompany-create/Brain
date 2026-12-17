/** Versioned, root-anchored command segments. A segment limit bounds individual
 * storage objects, not lifetime history. The mutable head is published by CAS;
 * full pages are archived under their content digest before advancing the head. */
import { historicalDigest } from "./historical-memory";
import { commandSignal, emptyCommands, nextCommand, parseOperatorCommand, type CommandEvent, type CommandJournal } from "./operator-cognition";
import type { SnapshotPayload } from "./sovereign-persist";
export const COMMAND_PAGE_SIZE=32;
export const COMMAND_RETRY_MS=24*60*60*1000;
export const COMMAND_CLOCK_SKEW_MS=120000;
const hex=/^[a-f0-9]{64}$/;
type Input=ReturnType<typeof parseOperatorCommand>;
export type RequestInput=Input & {requestId:string};
export type SegmentedCommand=CommandEvent & {requestId:string};
export type ArchiveRef={digest:string;lastSequence:number;lastEventDigest:string;lastCreatedAt:string};
export type CommandSegment={format:"brain-operator-segment-v2";rootDigest:string;legacyDigest:string;legacyCount:number;previous:ArchiveRef|null;events:SegmentedCommand[]};
const object=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==="object"&&!Array.isArray(v);
const iso=(v:unknown):v is string=>typeof v==="string"&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
export function requestTimestamp(id:unknown):number {
  if(typeof id!=="string") throw Error("command_request_id_required");
  const match=/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z):([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/.exec(id);
  if(!match||!iso(match[1])) throw Error("invalid_command_request_id");
  return Date.parse(match[1]);
}
export function parseRequest(body:unknown,now=Date.now()):RequestInput {
  const input=parseOperatorCommand(body);
  if(!object(body)) throw Error("invalid_operator_command");
  const issued=requestTimestamp(body.request_id);
  if(issued>now+COMMAND_CLOCK_SKEW_MS||issued<now-COMMAND_RETRY_MS) throw Error("command_request_expired_or_clock_skew");
  return {...input,requestId:body.request_id as string};
}
export function initialSegment(rootDigest:string,legacy:CommandJournal):CommandSegment {
  if(!hex.test(rootDigest)||legacy.rootDigest!==rootDigest) throw Error("command_root_mismatch");
  return {format:"brain-operator-segment-v2",rootDigest,legacyDigest:historicalDigest(legacy),legacyCount:legacy.events.length,previous:null,events:[]};
}
export function lastSequence(segment:CommandSegment):number {
  return segment.events.at(-1)?.sequence??segment.previous?.lastSequence??segment.legacyCount;
}
export function archiveRef(segment:CommandSegment):ArchiveRef {
  const last=segment.events.at(-1);
  if(!last||segment.events.length!==COMMAND_PAGE_SIZE) throw Error("archive_requires_full_page");
  return {digest:historicalDigest(segment),lastSequence:last.sequence,lastEventDigest:last.digest,lastCreatedAt:last.createdAt};
}
export function rollSegment(segment:CommandSegment):CommandSegment {
  return {...segment,previous:archiveRef(segment),events:[]};
}
export function nextSegmentCommand(root:SnapshotPayload,segment:CommandSegment,input:RequestInput,createdAt:string):SegmentedCommand {
  const issued=requestTimestamp(input.requestId);
  const prior=segment.events.at(-1);
  const lastClock=prior?.createdAt??segment.previous?.lastCreatedAt;
  if(!iso(createdAt)||Date.parse(createdAt)<issued-COMMAND_CLOCK_SKEW_MS||Date.parse(createdAt)>issued+COMMAND_RETRY_MS||
    (lastClock&&createdAt<lastClock)||segment.events.length>=COMMAND_PAGE_SIZE) throw Error("invalid_command_clock_or_page");
  if(segment.events.some(e=>e.requestId===input.requestId)) throw Error("duplicate_request");
  // Reuse the certified v1 semantic evaluator; its local sequence and ID are
  // replaced by the versioned global sequence and request-scoped identity.
  const semantic=nextCommand(root,emptyCommands(segment.rootDigest),{content:input.content,mode:input.mode},createdAt);
  const event={id:"op2-"+historicalDigest({rootDigest:segment.rootDigest,requestId:input.requestId}),
    sequence:lastSequence(segment)+1,previousDigest:prior?.digest??segment.previous?.lastEventDigest??segment.legacyDigest,
    createdAt,input:semantic.input,result:semantic.result,requestId:input.requestId};
  if(!Number.isSafeInteger(event.sequence)) throw Error("command_sequence_overflow");
  return {...event,digest:historicalDigest(event)};
}
export function verifySegment(value:unknown,root:SnapshotPayload,legacy:CommandJournal,expected?:ArchiveRef):CommandSegment {
  const base=initialSegment(legacy.rootDigest,legacy);
  if(!object(value)||value.format!==base.format||value.rootDigest!==base.rootDigest||value.legacyDigest!==base.legacyDigest||
    value.legacyCount!==base.legacyCount||!Array.isArray(value.events)||value.events.length<1||value.events.length>COMMAND_PAGE_SIZE) throw Error("invalid_command_segment");
  if(value.previous!==null) {
    const p=value.previous;
    if(!object(p)||typeof p.digest!=="string"||!hex.test(p.digest)||typeof p.lastEventDigest!=="string"||!hex.test(p.lastEventDigest)||
      typeof p.lastSequence!=="number"||!Number.isSafeInteger(p.lastSequence)||p.lastSequence<=base.legacyCount||
      (p.lastSequence-base.legacyCount)%COMMAND_PAGE_SIZE!==0||!iso(p.lastCreatedAt)) throw Error("invalid_archive_pointer");
    base.previous={digest:p.digest,lastSequence:p.lastSequence,lastEventDigest:p.lastEventDigest,lastCreatedAt:p.lastCreatedAt};
  }
  for(const raw of value.events) {
    if(!object(raw)||!object(raw.input)||typeof raw.input.content!=="string"||typeof raw.input.mode!=="string"||typeof raw.requestId!=="string"||!iso(raw.createdAt)) throw Error("invalid_segment_event");
    const event=nextSegmentCommand(root,base,{content:raw.input.content,mode:raw.input.mode as Input["mode"],requestId:raw.requestId},raw.createdAt);
    if(historicalDigest(raw)!==historicalDigest(event)) throw Error("invalid_segment_event_digest");
    base.events.push(event);
  }
  if(historicalDigest(value)!==historicalDigest(base)) throw Error("invalid_segment_envelope");
  if(expected&&historicalDigest(archiveRef(base))!==historicalDigest(expected)) throw Error("archive_link_mismatch");
  return base;
}
export function findRequest(segment:CommandSegment,input:RequestInput):SegmentedCommand|undefined {
  const found=segment.events.find(e=>e.requestId===input.requestId);
  if(found&&historicalDigest(found.input)!==historicalDigest({content:input.content,mode:input.mode})) throw Error("command_request_conflict");
  return found;
}
export function needsEarlierPage(segment:CommandSegment,input:RequestInput):boolean {
  return !!segment.previous&&Date.parse(segment.previous.lastCreatedAt)>=requestTimestamp(input.requestId)-COMMAND_CLOCK_SKEW_MS;
}
export function segmentSignal(event:SegmentedCommand) {
  return commandSignal(event);
}
