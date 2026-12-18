import type { AtlasRow, Observation } from "./atlas-contract";

// Session-only observation evidence; never a durable ledger or runtime identity.
export const MAX_RECORDED_EVENTS = 250;
export const MAX_RECORDER_RECEIPTS = 32;
export const MAX_RECORDER_BYTES = 1024 * 1024;
type Continuity = "initial" | "overlap" | "unproven-gap" | "empty-window" | "context-reset" | "conflict" | "interrupted";
export type RecordedEvent = { row: AtlasRow; firstReceipt: string; lastReceipt: string; segment: number };
export type FlightReceipt = { at: string; continuity: Continuity; count: number; overlap: number };
export type FlightRecorder = {
  context: string | null; lastReceipt: string | null; segment: number;
  events: RecordedEvent[]; receipts: FlightReceipt[]; previousIds: string[];
  continuity: Continuity; discarded: number; conflicts: number;
};
export function emptyFlightRecorder(): FlightRecorder {
  return {context:null,lastReceipt:null,segment:0,events:[],receipts:[],previousIds:[],continuity:"initial",discarded:0,conflicts:0};
}
const encoder = new TextEncoder();
const contextOf = (value: Observation) => value.origin === "historical-snapshot"
  ? "archive:" + value.snapshotSha256 : "upstream:identity-unverified";
function identical(a: AtlasRow,b: AtlasRow): boolean {
  const keys = new Set([...Object.keys(a.fields),...Object.keys(b.fields)]);
  return [...keys].every(key=>Object.is(a.fields[key],b.fields[key]));
}
export function interruptFlightRecorder(prior: FlightRecorder): FlightRecorder {
  return {...prior,continuity:"interrupted",previousIds:[]};
}
function receipt(prior: FlightRecorder, next: FlightReceipt): FlightReceipt[] {
  return [...prior.receipts,next].slice(-MAX_RECORDER_RECEIPTS);
}
export function recordFlightWindow(prior: FlightRecorder, value: Observation): FlightRecorder {
  if (value.source !== "events") return prior;
  const context = contextOf(value);
  const changedContext = prior.context !== null && prior.context !== context;
  const at = value.receivedAt;
  // Reject backwards receipts even across a reported authority transition.
  if (prior.lastReceipt !== null && Date.parse(at) < Date.parse(prior.lastReceipt)) {
    return {...prior,continuity:"conflict",previousIds:[],conflicts:prior.conflicts+1,
      receipts:receipt(prior,{at,continuity:"conflict",count:value.records.length,overlap:0})};
  }
  const state = changedContext ? emptyFlightRecorder() : prior;
  const existing = new Map(state.events.map(item=>[item.row.id,item]));
  const previous = new Set(state.previousIds);
  const overlap = value.records.filter(row=>previous.has(row.id)).length;
  const conflicting = value.records.filter(row=>{
    const old=existing.get(row.id);
    return old !== undefined && !identical(old.row,row);
  }).length;
  if (conflicting) {
    return {...state,continuity:"conflict",previousIds:[],conflicts:state.conflicts+Math.max(1,conflicting),
      receipts:receipt(state,{at,continuity:"conflict",count:value.records.length,overlap})};
  }
  const continuity: Continuity = changedContext ? "context-reset" : state.context === null ? "initial"
    : value.records.length === 0 ? "empty-window" : overlap > 0 ? "overlap" : "unproven-gap";
  const segment = state.segment + (continuity === "unproven-gap" || continuity === "empty-window" ? 1 : 0);
  for(const row of value.records){
    const old=existing.get(row.id);
    existing.set(row.id,old ? {...old,lastReceipt:at} : {row,firstReceipt:at,lastReceipt:at,segment});
  }
  const ordered=[...existing.values()].sort((a,b)=>Date.parse(String(b.row.fields.occurred_at))-Date.parse(String(a.row.fields.occurred_at)) || (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0));
  const retained: RecordedEvent[]=[];
  let bytes=2; // JSON array delimiters
  for (const item of ordered) {
    const size=encoder.encode(JSON.stringify(item)).byteLength + (retained.length ? 1 : 0);
    if(retained.length >= MAX_RECORDED_EVENTS || bytes+size > MAX_RECORDER_BYTES) break;
    retained.push(item);bytes+=size;
  }
  return {context,lastReceipt:at,segment,events:retained,previousIds:value.records.map(row=>row.id),
    receipts:receipt(state,{at,continuity,count:value.records.length,overlap}),continuity,
    discarded:state.discarded+ordered.length-retained.length,conflicts:state.conflicts};
}
export function observedCorrelation(state: FlightRecorder, id: string): RecordedEvent[] {
  const event=state.events.find(item=>item.row.id===id);
  const correlation=event?.row.fields.correlation_id;
  if(typeof correlation !== "string" || !correlation.trim()) return event ? [event] : [];
  // An equal reported correlation identifier is not proof of causation.
  return state.events.filter(item=>item.segment===event?.segment && item.row.fields.correlation_id===correlation);
}
