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
export function projectObservation(source: AtlasSource, raw: unknown, receivedAt: string): Observation {
  const spec = ATLAS_SOURCES[source];
  if (!object(raw) || !Number.isFinite(Date.parse(receivedAt))) throw Error("invalid_envelope");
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
      if (!scalar(value)) throw Error("invalid_field");
      if (typeof value === "number" && /confidence|probability|reliability|trust_score|brier_score/.test(field) && (value < 0 || value > 1)) throw Error("invalid_probability");
      if (field.endsWith("_at") && value !== null && (typeof value !== "string" || !Number.isFinite(Date.parse(value)))) throw Error("invalid_timestamp");
      fields[field] = value;
    }
    if (Object.keys(fields).length === 0) throw Error("no_observable_fields");
    return { id, fields };
  });
  return { origin: "upstream", version: 1, source, endpoint: spec.path, receivedAt, records, totalInResponse: items.length, truncated: items.length > MAX_RECORDS, nextCursorPresent: typeof raw.next_cursor === "string" && raw.next_cursor.length > 0 };
}
export function validateObservation(source: AtlasSource, value: unknown): Observation {
  if (!object(value) || (value.origin !== "upstream" && value.origin !== "historical-snapshot") || (value.origin === "historical-snapshot" ? typeof value.snapshotSha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.snapshotSha256) : value.snapshotSha256 !== undefined) || value.version !== 1 || value.source !== source || value.endpoint !== ATLAS_SOURCES[source].path ||
      typeof value.receivedAt !== "string" || !Number.isFinite(Date.parse(value.receivedAt)) ||
      !Array.isArray(value.records) || value.records.length > MAX_RECORDS ||
      typeof value.totalInResponse !== "number" || !Number.isSafeInteger(value.totalInResponse) ||
      value.totalInResponse < value.records.length || typeof value.truncated !== "boolean" ||
      typeof value.nextCursorPresent !== "boolean") throw Error("invalid_observation");
  const ids = new Set<string>();
  const records = value.records.map((row: unknown) => {
    if (!object(row) || typeof row.id !== "string" || !row.id.trim() || row.id.length > 256 || ids.has(row.id) || !object(row.fields)) throw Error("invalid_row");
    ids.add(row.id);
    const fields: Record<string, Scalar> = {};
    for (const [key, field] of Object.entries(row.fields)) {
      if (!(ATLAS_SOURCES[source].fields as readonly string[]).includes(key) || !scalar(field)) throw Error("invalid_projection");
      fields[key] = field;
    }
    if (!Object.keys(fields).length) throw Error("empty_projection");
    return { id: row.id, fields };
  });
  return { origin: value.origin, ...(typeof value.snapshotSha256 === "string" ? {snapshotSha256: value.snapshotSha256} : {}), version: 1, source, endpoint: ATLAS_SOURCES[source].path, receivedAt: value.receivedAt, records, totalInResponse: value.totalInResponse, truncated: value.truncated, nextCursorPresent: value.nextCursorPresent };
}
export function observationAge(value: Observation, now: number): "recent receipt" | "stale receipt" {
  const age = now - Date.parse(value.receivedAt);
  return age >= 0 && age <= 30000 ? "recent receipt" : "stale receipt";
}
