/**
 * Evidence-bounded cognition, starting from a separately verified historical root.
 * This first continuation plans investigations; it cannot manufacture evidence,
 * resolve predictions, change historical beliefs or claim independent verification.
 */
import { historicalDigest, isHistoricalPayload } from "./historical-memory";
import type { SnapshotPayload } from "./sovereign-persist";

export const MAX_CONTINUATION_CYCLES = 128;
export const MAX_JOURNAL_BYTES = 1048576;
const hex = /^[a-f0-9]{64}$/;
const object = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === "object" && !Array.isArray(x);
const id = (x: unknown): string | null => typeof x === "string" && x.length > 0 ? x : null;
const ids = (x: unknown): string[] => Array.isArray(x) ? [...new Set(x.filter((v): v is string => typeof v === "string" && v.length > 0))].sort() : [];
const rows = (x: unknown[]): Record<string, unknown>[] => x.filter(object);
const timestamp = (x: unknown): x is string => typeof x === "string" && Number.isFinite(Date.parse(x)) && new Date(x).toISOString() === x;

export type CognitivePlan = {
  kind: "evidence_review" | "prediction_review" | "await_observation";
  beliefId: string | null;
  predictionId: string | null;
  recordedEvidenceIds: string[];
  missingEvidenceIds: string[];
  externalVerification: "not_established";
  decision: string;
};
export type CognitiveCycle = {
  sequence: number;
  tick: number;
  completedAt: string;
  rootDigest: string;
  previousDigest: string;
  kind: "bounded_investigation_planning";
  plan: CognitivePlan;
  digest: string;
};
export type ContinuationJournal = {
  format: "brain-continuation-v1";
  rootDigest: string;
  baseTick: number;
  cycles: CognitiveCycle[];
};

export function emptyJournal(root: SnapshotPayload, rootDigest: string): ContinuationJournal {
  if (!hex.test(rootDigest) || !isHistoricalPayload(root)) throw Error("invalid_continuation_root");
  return { format: "brain-continuation-v1", rootDigest, baseTick: root.ticks, cycles: [] };
}

/** Select an unresolved investigation from actual stored records, not seed templates. */
export function planInvestigation(root: SnapshotPayload, prior: readonly CognitiveCycle[]): CognitivePlan {
  const known = new Set(rows(root.evidence).map(row => id(row.id)).filter((v): v is string => v !== null));
  const beliefs = rows(root.beliefs).map(row => {
    const linked = ids(row.evidence_ids);
    const key = id(row.id) ?? "";
    const reviewed = prior.filter(c => c.plan.beliefId === key).length;
    return { key, linked, recorded: linked.filter(v => known.has(v)), missing: linked.filter(v => !known.has(v)),
      confidence: typeof row.confidence === "number" ? row.confidence : 0, contested: row.state === "contested", reviewed };
  }).sort((a,b) => a.reviewed-b.reviewed || Number(b.contested)-Number(a.contested) || b.missing.length-a.missing.length || a.recorded.length-b.recorded.length || a.confidence-b.confidence || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const predictions = rows(root.predictions).filter(row => row.status === "open" && id(row.id) !== null)
    .sort((a,b) => String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0);
  const unseenPrediction = predictions.find(p => !prior.some(c => c.plan.predictionId === p.id));
  if (unseenPrediction) {
    const linked = beliefs.find(b => b.key === unseenPrediction.belief_id);
    return { kind:"prediction_review", predictionId:String(unseenPrediction.id), beliefId:linked?.key ?? null,
      recordedEvidenceIds:linked?.recorded ?? [], missingEvidenceIds:linked?.missing ?? [], externalVerification:"not_established",
      decision:"Seek an independently observed outcome matching the prediction before resolving it." };
  }
  const candidate = beliefs.find(b => b.reviewed === 0);
  if (candidate) return { kind:"evidence_review", beliefId:candidate.key, predictionId:null,
    recordedEvidenceIds:candidate.recorded, missingEvidenceIds:candidate.missing, externalVerification:"not_established",
    decision:"Investigate missing or unverified evidence provenance; preserve the existing belief and confidence until independently supported." };
  return { kind:"await_observation", beliefId:null, predictionId:null, recordedEvidenceIds:[], missingEvidenceIds:[],
    externalVerification:"not_established", decision:"No new verified information is available. Await an independently attributable observation rather than inventing a result." };
}

export function nextCycle(root: SnapshotPayload, journal: ContinuationJournal, completedAt: string): CognitiveCycle | null {
  if (!timestamp(completedAt)) throw Error("invalid_cycle_clock");
  if (journal.cycles.length >= MAX_CONTINUATION_CYCLES) throw Error("continuation_capacity_reached");
  const last = journal.cycles.at(-1);
  if (last && completedAt < last.completedAt) throw Error("continuation_clock_rollback");
  if (last && completedAt.slice(0,10) === last.completedAt.slice(0,10)) return null;
  const plan = planInvestigation(root,journal.cycles);
  // Idle calls do not inflate completed cognition counters.
  if (plan.kind === "await_observation") return null;
  const event = { sequence:journal.cycles.length+1, tick:root.ticks+journal.cycles.length+1, completedAt,
    rootDigest:journal.rootDigest, previousDigest:last?.digest ?? journal.rootDigest,
    kind:"bounded_investigation_planning" as const, plan };
  return {...event,digest:historicalDigest(event)};
}

/** Recompute each event from the original root and verified prefix. */
export function verifyJournal(value: unknown, root: SnapshotPayload, rootDigest: string): ContinuationJournal {
  const journal = emptyJournal(root,rootDigest);
  if (!object(value) || value.format !== journal.format || value.rootDigest !== rootDigest ||
      value.baseTick !== root.ticks || !Array.isArray(value.cycles) || value.cycles.length > MAX_CONTINUATION_CYCLES) throw Error("invalid_continuation_journal");
  for (const event of value.cycles) {
    if (!object(event) || !timestamp(event.completedAt)) throw Error("invalid_continuation_event");
    const expected = nextCycle(root,journal,event.completedAt);
    if (!expected || historicalDigest(event) !== historicalDigest(expected)) throw Error("invalid_continuation_chain");
    journal.cycles.push(expected);
  }
  if (historicalDigest(value) !== historicalDigest(journal)) throw Error("invalid_continuation_envelope");
  return journal;
}
