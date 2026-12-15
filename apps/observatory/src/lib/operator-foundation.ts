/** Narrow, runtime-checked observation contracts for the essential operator UI.
 * No dependency on the graph, browser storage, or experimental cognition.
 */
export const SURFACES = ["health", "beliefs", "evidence", "working-memory", "predictions", "outcomes", "learning-events", "signals"] as const;
export type Surface = typeof SURFACES[number];
export type Field = { label: string; value: string };
export type Observation = { fields: Field[]; rows: { id: string; fields: Field[] }[]; returned: number | null; total: number | null; truncated: boolean };
const MAX_ROWS = 50;
const MAX_TEXT = 1200;
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid observation object");
  return value as Record<string, unknown>;
}
function text(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("Invalid observation text");
  return value.length > MAX_TEXT ? value.slice(0, MAX_TEXT) + "…" : value;
}
function identity(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 256) throw new Error("Invalid observation identity");
  return value;
}
function probability(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) throw new Error("Invalid probability");
  return String(value);
}
function num(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("Invalid observation number");
  return String(value);
}
function count(value: unknown): string {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("Invalid observation count");
  return String(value);
}
function optional(value: unknown, parser: (value: unknown) => string): string {
  return value === null || value === undefined ? "Not reported" : parser(value);
}
function field(label: string, value: string): Field { return { label, value }; }
export function decodeObservation(surface: Surface, payload: unknown): Observation {
  const data = object(payload);
  const empty = { rows: [], returned: null, total: null, truncated: false };
  if (surface === "health") return { ...empty, fields: [
    field("Reported runtime status", text(data.status)),
    field("Version", optional(data.version, text)),
    field("Persistence", optional(data.persistence, text)),
    field("Database", optional(data.database, text)),
    field("Beliefs reported", optional(data.beliefs, count)),
    field("Cycles reported", optional(data.heartbeat == null ? null : object(data.heartbeat).ticks, count)),
  ] };
  if (surface === "working-memory") return { ...empty, fields: [
    field("Working set", optional(data.size, count)), field("Capacity", optional(data.capacity, count)),
    field("Observed at", optional(data.observed_at, text)), field("Cycle", optional(data.cycle_id, text)),
    field("Source", optional(data.source, text)),
  ] };
  if (!Array.isArray(data.items)) throw new Error("Invalid observation list");
  const seen = new Set<string>();
  const rows = data.items.slice(0, MAX_ROWS).map((value: unknown) => {
    const row = object(value);
    const id = identity(row.id);
    if (seen.has(id)) throw new Error("Duplicate observation identity");
    seen.add(id);
    let fields: Field[];
    switch (surface) {
      case "beliefs": fields = [field("Statement", text(row.statement)), field("Confidence", probability(row.confidence)), field("State", text(row.state))]; break;
      case "evidence": fields = [field("Claim", text(row.claim)), field("Source", text(row.source_id)), field("Reliability", probability(row.reliability))]; break;
      case "predictions": {
        // The canonical Python serializer reports confidence, not necessarily a calibrated probability.
        if (row.forecast_probability == null && row.confidence == null) throw new Error("Prediction uncertainty not reported");
        fields = [field("Statement", optional(row.statement, text)),
          field("Forecast probability", optional(row.forecast_probability, probability)),
          field("Confidence", optional(row.confidence, probability)),
          field("State", optional(row.status, text))];
        break;
      }
      case "outcomes": fields = [field("Value created", num(row.value_created)), field("Prediction accuracy", optional(row.prediction_accuracy, num)), field("Prediction ID", optional(row.prediction_id, text))]; break;
      case "learning-events": fields = [field("Event", text(row.event_type)), field("Occurred", text(row.occurred_at)), field("Aggregate ID", optional(row.aggregate_id, text))]; break;
      case "signals": fields = [field("Source", optional(row.source_id ?? row.source_key, text)), field("Status", optional(row.status, text)), field("Content", optional(row.content ?? row.claim ?? (row.metadata && typeof row.metadata === "object" ? object(row.metadata).content : null), text))]; break;
      default: throw new Error("Unsupported observation surface");
    }
    return { id, fields };
  });
  const total = data.total == null ? null : Number(count(data.total));
  if (total !== null && total < data.items.length) throw new Error("Inconsistent observation count");
  return { fields: [], rows, returned: data.items.length, total, truncated: data.items.length > MAX_ROWS || Boolean(data.next_cursor) || (total !== null && total > rows.length) };
}
export type Receipt = { id: string; status: string };
export function decodeReceipt(payload: unknown): Receipt {
  const data = object(payload);
  const id = identity(data.inbox_id ?? data.id);
  const status = text(data.status);
  if (!["accepted", "pending", "queued", "processing", "completed", "failed"].includes(status)) throw new Error("Unknown command status");
  return { id, status };
}
export function decodeKeyedReceipt(payload: unknown, key: string): Receipt {
  const data = object(payload);
  if (data.contract !== "durable-signal-v1" || data.idempotency_key !== key) throw new Error("Unverified keyed receipt");
  return decodeReceipt(data);
}
export const SIGNAL_KEY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export class ReadFailure extends Error {
  constructor(public readonly status: number) { super("Observation HTTP " + status); }
}
export async function observe(surface: Surface, signal: AbortSignal): Promise<Observation> {
  const response = await fetch("/api/brain/" + surface, { signal, cache: "no-store", credentials: "same-origin", redirect: "error" });
  if (!response.ok) throw new ReadFailure(response.status);
  return decodeObservation(surface, await response.json());
}

export type ExecutionProgress = {sequence: number; phase: string; recordedAt: string; ageSeconds: number | null; state: "recent_checkpoint" | "stale_checkpoint" | "released"; inboxId: string | null; cycleId: string | null};
export type ExecutionObservation = { progress: ExecutionProgress | null; generation: number; held: boolean; acquiredAt: string | null; truncated: boolean; items: {id: string; status: "processing" | "failed"; attempts: number; claimedAt: string | null}[] };
export type CognitiveActivity = { execution: ExecutionObservation | null; observedAt: string; truncated: boolean; items: { id: string; summary: string; type: string; at: string; aggregate: string; correlation: string | null; causation: string | null }[] };
function timestamp(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(value) || !Number.isFinite(Date.parse(value)) || !/(Z|[+-]\d{2}:\d{2})$/.test(value)) throw new Error("Invalid activity timestamp");
  return value;
}
function decodeProgress(raw: unknown, held: boolean): ExecutionProgress | null {
  if (raw === null || raw === undefined) return null;
  const p = object(raw);
  const sequence = Number(count(p.sequence));
  if (sequence < 1 || (p.state !== "recent_checkpoint" && p.state !== "stale_checkpoint" && p.state !== "released")) throw new Error("Invalid progress state");
  const ageSeconds = p.age_seconds === null ? null : Number(num(p.age_seconds));
  const fresh = ageSeconds !== null && ageSeconds >= 0 && ageSeconds <= 30;
  if (p.state !== (held ? fresh ? "recent_checkpoint" : "stale_checkpoint" : "released")) throw new Error("Inconsistent progress freshness");
  return {sequence,phase:identity(p.phase),recordedAt:timestamp(p.recorded_at),ageSeconds,state:p.state,
    inboxId:p.inbox_id === null ? null : identity(p.inbox_id),cycleId:p.cycle_id === null ? null : identity(p.cycle_id)};
}
function decodeExecution(raw: unknown): ExecutionObservation | null {
  if (raw === null || raw === undefined) return null;
  const data = object(raw);
  if (data.contract !== "durable-claims-v1" || typeof data.held !== "boolean" || typeof data.truncated !== "boolean" || !Array.isArray(data.items) || data.items.length > 20) throw new Error("Invalid execution observation");
  const generation = Number(count(data.generation));
  const acquiredAt = data.acquired_at === null ? null : timestamp(data.acquired_at);
  if (data.held !== (acquiredAt !== null)) throw new Error("Inconsistent reservation");
  const seen = new Set<string>();
  return { progress: decodeProgress(data.progress, data.held), generation, held: data.held, acquiredAt, truncated: data.truncated, items: data.items.map((raw: unknown) => {
    const item = object(raw);
    const id = identity(item.id);
    if (seen.has(id) || (item.status !== "processing" && item.status !== "failed")) throw new Error("Invalid execution claim");
    seen.add(id);
    const attempts = Number(count(item.attempts));
    if (attempts < 1) throw new Error("Invalid attempt");
    return {id, status: item.status, attempts, claimedAt: item.claimed_at === null ? null : timestamp(item.claimed_at)};
  }) };
}
export function decodeCognitiveActivity(value: unknown): CognitiveActivity {
  const data = object(value);
  if (data.contract !== "recorded-cognition-v1" || typeof data.truncated !== "boolean" || !Array.isArray(data.items) || data.items.length > 50) throw new Error("Invalid activity contract");
  const seen = new Set<string>();
  return { execution: decodeExecution(data.execution), observedAt: timestamp(data.observed_at), truncated: data.truncated, items: data.items.map((raw: unknown) => {
    const item = object(raw);
    const id = identity(item.id);
    if (seen.has(id)) throw new Error("Duplicate activity identity");
    seen.add(id);
    return { id, summary: text(item.summary), type: identity(item.event_type), at: timestamp(item.occurred_at),
      aggregate: identity(item.aggregate_type) + " " + identity(item.aggregate_id),
      correlation: item.correlation_id === null ? null : identity(item.correlation_id),
      causation: item.causation_id === null ? null : identity(item.causation_id) };
  }) };
}
