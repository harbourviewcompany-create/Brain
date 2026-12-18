// Atlas v1: bounded, explicitly attributable observations, not a cognitive store.
export const ATLAS_SOURCES = {
  health: { path: "health", label: "Runtime health", kind: "object", fields: ["status", "version", "persistence", "database"] },
  runner: { path: "runner/status", label: "Execution status", kind: "object", fields: ["ticks", "total_processed", "working_memory_size", "continuous_daemon"] },
  signals: { path: "signals", label: "Perception", kind: "list", fields: ["source_id", "attention_score", "created_at"] },
  events: { path: "learning-events", label: "Execution events", kind: "list", fields: ["event_type", "aggregate_type", "aggregate_id", "occurred_at", "correlation_id"] },
  beliefs: { path: "beliefs", label: "Beliefs", kind: "list", fields: ["statement", "confidence", "state", "version", "created_at"] },
  evidence: { path: "evidence", label: "Evidence", kind: "list", fields: ["claim", "source_id", "reliability", "supports", "created_at"] },
  predictions: { path: "predictions", label: "Predictions", kind: "list", fields: ["statement", "forecast_probability", "actual_outcome", "brier_score", "belief_id", "status"] },
  outcomes: { path: "outcomes", label: "Outcomes", kind: "list", fields: ["action_id", "prediction_id", "prediction_accuracy", "value_created", "created_at"] },
  curiosity: { path: "curiosity", label: "Open questions", kind: "list", fields: ["title", "linked_object_id", "linked_object_type", "priority", "status"] },
  sources: { path: "sources", label: "Source records", kind: "list", fields: ["name", "kind", "trust_score", "status"] },
  approvals: { path: "approvals", label: "Approval records", kind: "list", fields: ["action_id", "state", "external_consequence"] },
} as const;
export type AtlasSource = keyof typeof ATLAS_SOURCES;
export const MAX_RECORDS = 100;
export const MAX_BYTES = 524288;
export const MAX_TEXT = 4000;
export type Scalar = string | number | boolean | null;
export type AtlasRow = { id: string; fields: Record<string, Scalar> };
export type Observation = { origin: "upstream" | "historical-snapshot"; snapshotSha256?: string; version: 1; source: AtlasSource; endpoint: string; receivedAt: string; records: AtlasRow[]; totalInResponse: number; truncated: boolean; nextCursorPresent: boolean };
export function isAtlasSource(value: string): value is AtlasSource {
  return Object.prototype.hasOwnProperty.call(ATLAS_SOURCES, value);
}
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function scalar(value: unknown): value is Scalar {
  return value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)) || (typeof value === "string" && value.length <= MAX_TEXT);
}
// Shared semantic validation at both transport boundaries. A numeric string is
// not a probability; a receipt timestamp is not an execution timestamp.
const unitFields = new Set(["confidence","forecast_probability","reliability","trust_score","brier_score","prediction_accuracy"]);
const countFields = new Set(["ticks","total_processed","working_memory_size"]);
const numericFields = new Set(["attention_score","priority","value_created"]);
const booleanFields = new Set(["continuous_daemon","supports","actual_outcome","external_consequence"]);
function validTimestamp(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value));
}
function validField(source: AtlasSource, key: string, value: unknown): value is Scalar {
  if (!scalar(value)) return false;
  if (value === null) return true;
  if (unitFields.has(key)) return typeof value === "number" && value >= 0 && value <= 1;
  if (countFields.has(key) || (source === "beliefs" && key === "version")) return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (numericFields.has(key)) return typeof value === "number";
  if (booleanFields.has(key)) return typeof value === "boolean";
  if (key.endsWith("_at")) return validTimestamp(value);
  return typeof value === "string";
}
function requireCore(source: AtlasSource, fields: Record<string, Scalar>): void {
  if (source === "events" && (typeof fields.event_type !== "string" || !fields.event_type.trim() || !validTimestamp(fields.occurred_at))) throw Error("event_core_missing");
  if (source === "beliefs" && (typeof fields.statement !== "string" || !fields.statement.trim() || typeof fields.confidence !== "number" || typeof fields.state !== "string" || !fields.state.trim())) throw Error("belief_core_missing");
}
export function projectObservation(source: AtlasSource, raw: unknown, receivedAt: string): Observation {
  const spec = ATLAS_SOURCES[source];
  if (!object(raw) || !validTimestamp(receivedAt)) throw Error("invalid_envelope");
  const items: unknown[] = spec.kind === "list" ? (Array.isArray(raw.items) ? raw.items : (() => { throw Error("invalid_list"); })()) : [raw];
  const ids = new Set<string>();
  const records = items.slice(0, MAX_RECORDS).map((item) => {
    if (!object(item)) throw Error("invalid_record");
    const id = spec.kind === "object" ? source : item.id;
    if (typeof id !== "string" || !id.trim() || id.length > 256 || ids.has(id)) throw Error("invalid_identity");
    ids.add(id);
    const fields: Record<string, Scalar> = {};
    for (const field of spec.fields) {
      if (!(field in item)) continue;
      const value = item[field];
      if (!validField(source, field, value)) throw Error("invalid_field");
      fields[field] = value;
    }
    if (Object.keys(fields).length === 0) throw Error("no_observable_fields");
    requireCore(source, fields);
    return { id, fields };
  });
  return { origin: "upstream", version: 1, source, endpoint: spec.path, receivedAt, records, totalInResponse: items.length, truncated: items.length > MAX_RECORDS, nextCursorPresent: typeof raw.next_cursor === "string" && raw.next_cursor.length > 0 };
}
export function validateObservation(source: AtlasSource, value: unknown): Observation {
  if (!object(value) || (value.origin !== "upstream" && value.origin !== "historical-snapshot") || (value.origin === "historical-snapshot" ? typeof value.snapshotSha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.snapshotSha256) : value.snapshotSha256 !== undefined) || value.version !== 1 || value.source !== source || value.endpoint !== ATLAS_SOURCES[source].path ||
      !validTimestamp(value.receivedAt) ||
      !Array.isArray(value.records) || value.records.length > MAX_RECORDS ||
      typeof value.totalInResponse !== "number" || !Number.isSafeInteger(value.totalInResponse) ||
      value.totalInResponse < value.records.length || typeof value.truncated !== "boolean" ||
      typeof value.nextCursorPresent !== "boolean" || value.truncated !== (value.totalInResponse > MAX_RECORDS) || value.records.length !== Math.min(value.totalInResponse, MAX_RECORDS) || (ATLAS_SOURCES[source].kind === "object" && (value.records.length !== 1 || value.nextCursorPresent))) throw Error("invalid_observation");
  const ids = new Set<string>();
  const records = value.records.map((row: unknown) => {
    if (!object(row) || typeof row.id !== "string" || !row.id.trim() || row.id.length > 256 || ids.has(row.id) || !object(row.fields)) throw Error("invalid_row");
    ids.add(row.id);
    const fields: Record<string, Scalar> = {};
    for (const [key, field] of Object.entries(row.fields)) {
      if (!(ATLAS_SOURCES[source].fields as readonly string[]).includes(key) || !validField(source, key, field)) throw Error("invalid_projection");
      fields[key] = field;
    }
    if (!Object.keys(fields).length) throw Error("empty_projection");
    if (ATLAS_SOURCES[source].kind === "object" && row.id !== source) throw Error("invalid_object_identity");
    requireCore(source, fields);
    return { id: row.id, fields };
  });
  return { origin: value.origin, ...(typeof value.snapshotSha256 === "string" ? {snapshotSha256: value.snapshotSha256} : {}), version: 1, source, endpoint: ATLAS_SOURCES[source].path, receivedAt: value.receivedAt, records, totalInResponse: value.totalInResponse, truncated: value.truncated, nextCursorPresent: value.nextCursorPresent };
}
export function observationAge(value: Observation, now: number): "recent receipt" | "stale receipt" {
  const age = now - Date.parse(value.receivedAt);
  return age >= 0 && age <= 30000 ? "recent receipt" : "stale receipt";
}

export type WindowComparison = { status: "initial" | "incompatible" | "compared"; newlySeen: number; changed: number; noLongerVisible: number; unchanged: number };
// Compare projected windows, not the underlying ledger. Absence is never a
// deletion and a newly seen record is never proof of recent creation.
export function compareObservationWindows(previous: Observation | null, next: Observation): WindowComparison {
  const empty = { newlySeen:0,changed:0,noLongerVisible:0,unchanged:0 };
  if (!previous) return { status:"initial", ...empty };
  if (previous.source !== next.source || previous.origin !== next.origin || previous.snapshotSha256 !== next.snapshotSha256 || Date.parse(next.receivedAt) < Date.parse(previous.receivedAt)) return {status:"incompatible",...empty};
  const prior = new Map(previous.records.map(row => [row.id,row.fields]));
  const current = new Set(next.records.map(row => row.id));
  const result: WindowComparison = {status:"compared",...empty};
  for (const row of next.records) {
    const old = prior.get(row.id);
    if (!old) result.newlySeen++;
    else {
      const keys = new Set([...Object.keys(old),...Object.keys(row.fields)]);
      if ([...keys].some(key => !Object.is(old[key],row.fields[key]))) result.changed++;
      else result.unchanged++;
    }
  }
  for (const id of prior.keys()) if (!current.has(id)) result.noLongerVisible++;
  return result;
}
export function chronologicalRows(observation: Observation): AtlasRow[] {
  if (observation.source !== "events") return observation.records;
  return [...observation.records].sort((a,b)=>Date.parse(String(b.fields.occurred_at))-Date.parse(String(a.fields.occurred_at)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
