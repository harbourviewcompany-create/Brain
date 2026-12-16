/**
 * Observatory runtime data integrity helpers.
 * Pure functions — no React, no I/O — so they can be verified in node scripts.
 */

export type IntegrityKind = "missing" | "malformed" | "rejected_element" | "empty";

export interface IntegrityIssue {
  path: string;
  kind: IntegrityKind;
  detail: string;
  rejectedCount?: number;
  preservedCount?: number;
}

export interface NormalizeResult<T> {
  value: T;
  issues: IntegrityIssue[];
}

/** Classify and coerce unknown into string[]. Distinguishes missing/malformed/empty. */
export function normalizeIdArray(
  value: unknown,
  path: string
): NormalizeResult<string[]> {
  if (value === undefined || value === null) {
    return {
      value: [],
      issues: [{ path, kind: "missing", detail: "relationship collection absent" }],
    };
  }
  if (!Array.isArray(value)) {
    return {
      value: [],
      issues: [
        {
          path,
          kind: "malformed",
          detail: `expected array, received ${typeof value}`,
        },
      ],
    };
  }
  const preserved: string[] = [];
  let rejected = 0;
  for (const item of value) {
    if (typeof item === "string" && item.trim()) {
      preserved.push(item);
    } else {
      rejected += 1;
    }
  }
  const issues: IntegrityIssue[] = [];
  if (rejected > 0) {
    issues.push({
      path,
      kind: "rejected_element",
      detail: `${rejected} non-string or empty element(s) rejected`,
      rejectedCount: rejected,
      preservedCount: preserved.length,
    });
  }
  if (value.length === 0) {
    issues.push({
      path,
      kind: "empty",
      detail: "relationship collection present and empty",
      preservedCount: 0,
    });
  }
  return { value: preserved, issues };
}

export interface ContradictionLike {
  id?: string;
  belief_ids?: unknown;
  left?: unknown;
  right?: unknown;
  supporting_evidence_ids?: unknown;
  contradicting_evidence_ids?: unknown;
}

export interface OpportunityLike {
  id?: string;
  belief_ids?: unknown;
}

export function normalizeContradictionRecord<T extends ContradictionLike>(
  item: T
): NormalizeResult<T> {
  const id = typeof item.id === "string" ? item.id : "unknown";
  const belief = normalizeIdArray(item.belief_ids, `contradiction:${id}.belief_ids`);
  // Legacy sovereign records explicitly identify the two beliefs as left/right.
  // Preserve those attributable links; do not infer evidence attribution.
  if (belief.issues.some((issue) => issue.kind === "missing") &&
      typeof item.left === "string" && item.left.trim() &&
      typeof item.right === "string" && item.right.trim()) {
    belief.value = [item.left, item.right];
  }
  const supporting = normalizeIdArray(
    item.supporting_evidence_ids,
    `contradiction:${id}.supporting_evidence_ids`
  );
  const contradicting = normalizeIdArray(
    item.contradicting_evidence_ids,
    `contradiction:${id}.contradicting_evidence_ids`
  );
  return {
    value: {
      ...item,
      belief_ids: belief.value,
      supporting_evidence_ids: supporting.value,
      contradicting_evidence_ids: contradicting.value,
    },
    issues: [...belief.issues, ...supporting.issues, ...contradicting.issues],
  };
}

export function normalizeOpportunityRecord<T extends OpportunityLike>(
  item: T
): NormalizeResult<T> {
  const id = typeof item.id === "string" ? item.id : "unknown";
  const belief = normalizeIdArray(item.belief_ids, `opportunity:${id}.belief_ids`);
  return {
    value: {
      ...item,
      belief_ids: belief.value,
    },
    issues: belief.issues,
  };
}

export function normalizeContradictionList<T extends ContradictionLike>(
  items: unknown,
  path = "contradictions"
): NormalizeResult<T[]> {
  if (items === undefined || items === null) {
    return {
      value: [],
      issues: [{ path, kind: "missing", detail: "collection absent" }],
    };
  }
  if (!Array.isArray(items)) {
    return {
      value: [],
      issues: [
        {
          path,
          kind: "malformed",
          detail: `expected array, received ${typeof items}`,
        },
      ],
    };
  }
  const value: T[] = [];
  const issues: IntegrityIssue[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const entry = items[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || typeof entry.id !== "string" || !entry.id.trim()) {
      issues.push({
        path: `${path}[${i}]`,
        kind: "malformed",
        detail: "record must be an object with a nonempty string id",
      });
      continue;
    }
    const normalized = normalizeContradictionRecord(entry as T);
    value.push(normalized.value);
    issues.push(...normalized.issues);
  }
  return { value, issues };
}

export function normalizeOpportunityList<T extends OpportunityLike>(
  items: unknown,
  path = "opportunities"
): NormalizeResult<T[]> {
  if (items === undefined || items === null) {
    return {
      value: [],
      issues: [{ path, kind: "missing", detail: "collection absent" }],
    };
  }
  if (!Array.isArray(items)) {
    return {
      value: [],
      issues: [
        {
          path,
          kind: "malformed",
          detail: `expected array, received ${typeof items}`,
        },
      ],
    };
  }
  const value: T[] = [];
  const issues: IntegrityIssue[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const entry = items[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || typeof entry.id !== "string" || !entry.id.trim()) {
      issues.push({
        path: `${path}[${i}]`,
        kind: "malformed",
        detail: "record must be an object with a nonempty string id",
      });
      continue;
    }
    const normalized = normalizeOpportunityRecord(entry as T);
    value.push(normalized.value);
    issues.push(...normalized.issues);
  }
  return { value, issues };
}

/** Format issues for ObservatorySnapshot.errors without inventing cognitive content. */
export function formatIntegrityErrors(issues: IntegrityIssue[]): string[] {
  return issues
    .filter((issue) => issue.kind !== "empty")
    .map((issue) => {
      const counts =
        issue.rejectedCount != null
          ? ` (rejected=${issue.rejectedCount}, preserved=${issue.preservedCount ?? 0})`
          : "";
      return `integrity:${issue.path}: ${issue.kind}: ${issue.detail}${counts}`;
    });
}

/** Read the raw envelope before any fallback can conceal a missing collection. */
export function readListEnvelope(value: unknown, path: string): NormalizeResult<unknown[]> {
  if (value == null) return { value: [], issues: [{ path, kind: "missing", detail: "response envelope absent" }] };
  if (typeof value !== "object" || Array.isArray(value)) {
    return { value: [], issues: [{ path, kind: "malformed", detail: "expected response object" }] };
  }
  const items = (value as { items?: unknown }).items;
  if (items == null) return { value: [], issues: [{ path, kind: "missing", detail: "items collection absent" }] };
  if (!Array.isArray(items)) return { value: [], issues: [{ path, kind: "malformed", detail: "items must be an array" }] };
  return { value: items, issues: [] };
}

export function hasIntegrityFailure(issues: readonly IntegrityIssue[]): boolean {
  return issues.some((issue) => issue.kind !== "empty");
}

/** A degraded observation never advances the last fully validated timestamp. */
export function observationFreshness(capturedAt: string, previousVerifiedAt: string | null, errors: readonly string[], issues: readonly IntegrityIssue[]) {
  const stale = errors.length > 0 || hasIntegrityFailure(issues);
  return { stale, verifiedAt: stale ? previousVerifiedAt : capturedAt };
}

/** A deterministic, delimiter-safe representation of JSON payloads. */
export function canonicalObservation(value: unknown): string {
  function canonical(input: unknown): unknown {
    if (Array.isArray(input)) return input.map(canonical);
    if (input !== null && typeof input === "object") {
      return Object.fromEntries(Object.entries(input).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, canonical(item)]));
    }
    return input;
  }
  return JSON.stringify(canonical(value));
}

/** Retain only previously observed fields that the new record does not supply.
 * A malformed field cannot freeze the entire live collection. Explicit empty
 * arrays and valid incoming links are authoritative for that observation.
 */
export function reconcileRelationshipRecords<T extends { id?: string }>(
  current: NormalizeResult<T[]>, previous: readonly T[], prefix: string, fields: readonly (keyof T & string)[],
  onRetained: (path: string) => void = () => {},
): T[] {
  const known = new Map(previous.map((item) => [item.id, item]));
  return current.value.map((item) => {
    const prior = known.get(item.id);
    if (!prior) return item;
    const next = { ...item };
    for (const field of fields) {
      const missing = current.issues.some((issue) => issue.path === `${prefix}:${item.id}.${field}` &&
        (issue.kind === "missing" || issue.kind === "malformed"));
      const incoming = item[field];
      const old = prior[field];
      if (missing && Array.isArray(incoming) && incoming.length === 0 &&
          Array.isArray(old) && old.every((id) => typeof id === "string" && id.trim())) {
        next[field] = old;
        onRetained(`${prefix}:${item.id}.${field}`);
      }
    }
    return next;
  });
}

/** A bounded poll settles even if an underlying transport ignores cancellation. */
export async function runPollWithDeadline<T>(pending: Promise<T>, controller: AbortController, deadlineMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const cancellation = new Promise<never>((_, reject) => {
      onAbort = () => reject(new DOMException("poll cancelled", "AbortError"));
      if (controller.signal.aborted) onAbort();
      else controller.signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => {
        reject(new Error("poll deadline exceeded"));
        controller.abort();
      }, deadlineMs);
    });
    return await Promise.race([pending, cancellation]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) controller.signal.removeEventListener("abort", onAbort);
  }
}

/** Do not include the previous signature or sampling clocks in semantic history. */
export function observationSignature(snapshot: object): string {
  const semantic = Object.fromEntries(Object.entries(snapshot).filter(([key]) =>
    key !== "capturedAt" && key !== "verifiedAt" && key !== "signature" && key !== "sourceObservations"
  ));
  const sources = recordValue((snapshot as { sourceObservations?: unknown }).sourceObservations);
  if (sources) semantic.sourceObservations = Object.fromEntries(Object.entries(sources).map(([key, value]) => {
    const observation = recordValue(value);
    return [key, { status: observation?.status, retained: observation?.retained, retainedFields: observation?.retainedFields, issues: observation?.issues }];
  }));
  return canonicalObservation(semantic);
}

/** Per-endpoint read evidence. Validation is local, not a proof of upstream truth. */
export const OBSERVATION_SOURCES = {
  health: "/health", runner: "/runner/status", signals: "/signals", evidence: "/evidence",
  workingMemory: "/working-memory", beliefs: "/beliefs", predictions: "/predictions",
  edges: "/edges", contradictions: "/contradictions", curiosity: "/curiosity",
  sources: "/sources", approvals: "/approvals", opportunities: "/opportunities",
  outcomes: "/outcomes", learningEvents: "/learning-events", organism: "/organism/cockpit",
  selfState: "/organism/self-state", organismCuriosity: "/organism/curiosity",
  agencyActions: "/organism/agency-actions", quarantine: "/organism/quarantine",
  persistence: "/organism/persistence/status",
} as const;
export type ObservationSource = keyof typeof OBSERVATION_SOURCES;
export interface SourceObservation {
  endpoint: string;
  status: "fresh" | "empty" | "degraded" | "stale" | "unavailable";
  attemptedAt: string;
  receivedAt: string | null;
  lastValidatedAt: string | null;
  lastReceivedAt: string | null;
  retained: boolean;
  /** Timestamp of the newest projected payload; null when no usable data exists. */
  displayedAt: string | null;
  retainedFields: string[];
  issues: string[];
}
export type SourceObservations = Record<ObservationSource, SourceObservation>;

function recordValue(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
const str = (value: unknown) => typeof value === "string" && value.trim().length > 0;
const num = (value: unknown) => typeof value === "number" && Number.isFinite(value);
const ids = (value: unknown) => Array.isArray(value) && value.every(str);
const date = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value));
const bool = (value: unknown) => typeof value === "boolean";

/** Validate the observable fields that support the UI's semantic claims. Missing
 * legacy fields remain diagnostics; successful transport alone is not validation. */
export function validateSourcePayload(source: ObservationSource, raw: unknown): string[] {
  const issues: string[] = [];
  const check = (obj: Record<string, unknown>, path: string, field: string, predicate: (v: unknown) => boolean) => {
    if (!predicate(obj[field])) issues.push(`${path}.${field}: missing or invalid`);
  };
  const objectSources: ObservationSource[] = ["health", "runner", "workingMemory", "organism", "selfState", "persistence"];
  if (objectSources.includes(source)) {
    const obj = recordValue(raw);
    if (!obj) return ["response missing or not an object"];
    const require = (field: string, predicate: (v: unknown) => boolean) => check(obj, source, field, predicate);
    switch (source) {
      case "health": require("status", str); require("version", str); require("persistence", str); break;
      case "runner": require("ticks", num); require("total_processed", num); break;
      case "workingMemory": require("size", v => v === null || num(v)); require("capacity", v => v === null || num(v)); require("observed_at", v => v === null || date(v)); break;
      case "organism": if (!recordValue(obj.self_state) && !recordValue(obj.workspace) && !recordValue(obj.conscious_focus)) issues.push("organism: no recognizable cockpit read model"); break;
      case "selfState": if (!("current_focus_summary" in obj) && !("memory_pressure" in obj) && !("belief_count" in obj)) issues.push("selfState: no recognizable self-state"); break;
      case "persistence": require("store", str); require("reachable", bool); break;
    }
    return issues;
  }
  const bare = source === "organismCuriosity" || source === "agencyActions" || source === "quarantine";
  const collection = bare ? raw : recordValue(raw)?.items;
  if (!Array.isArray(collection)) return ["items collection missing or malformed"];
  const seen = new Set<string>();
  collection.forEach((value, index) => {
    const path = `${source}[${index}]`;
    const obj = recordValue(value);
    if (!obj) { issues.push(`${path}: invalid record`); return; }
    const require = (field: string, predicate: (v: unknown) => boolean) => check(obj, path, field, predicate);
    if (source !== "edges") {
      require("id", str);
      if (typeof obj.id === "string") {
        if (seen.has(obj.id)) issues.push(`${path}.id: duplicate`);
        seen.add(obj.id);
      }
    }
    switch (source) {
      case "signals": require("created_at", date); require("attention_score", num); require("source_id", str); break;
      case "evidence": require("claim", str); require("source_id", str); require("reliability", num); require("supports", v => v === null || bool(v)); require("belief_ids", ids); break;
      case "beliefs": require("statement", str); require("confidence", num); require("state", str);
        if (obj.evidence_ids !== undefined) require("evidence_ids", ids);
        if (obj.contradiction_ids !== undefined) require("contradiction_ids", ids);
        break;
      case "predictions": require("forecast_probability", num); break;
      case "edges": if (!str(obj.source ?? obj.source_node_id) || !str(obj.target ?? obj.target_node_id)) issues.push(`${path}: missing endpoints`);
        require("relation", str); require("weight", num); require("confidence", num); break;
      case "contradictions": require("belief_ids", ids); require("supporting_evidence_ids", ids); require("contradicting_evidence_ids", ids); require("status", str); break;
      case "opportunities": require("belief_ids", ids); require("title", str); require("status", str); require("expected_value", num); require("risk_score", num); break;
      case "curiosity": require("title", str); require("priority", num); require("status", str); break;
      case "sources": require("name", str); require("trust_score", num); require("status", str); break;
      case "approvals": require("action_id", str); require("state", str); break;
      case "outcomes": require("value_created", num); require("prediction_accuracy", num); if (!date(obj.created_at ?? obj.occurred_at)) issues.push(`${path}: timestamp missing or invalid`); break;
      case "learningEvents": require("event_type", str); require("occurred_at", date); require("payload", v => recordValue(v) !== null); break;
      case "organismCuriosity": if (!str(obj.question ?? obj.title)) issues.push(`${path}: question missing`); break;
      case "agencyActions": if (!str(obj.state ?? obj.approval_status)) issues.push(`${path}: state missing`); break;
      case "quarantine": require("reason", str); break;
    }
  });
  return issues;
}

/** Preserve the distinction between reception, validation, and retained display. */
export function sourceObservation(
  source: ObservationSource, previous: SourceObservation | undefined,
  attemptedAt: string, receivedAt: string | null, raw: unknown,
  issues: readonly string[], retained: boolean, retainedFields: readonly string[] = [], projected = receivedAt !== null && raw != null,
): SourceObservation {
  const invalid = issues.length > 0 || receivedAt === null;
  const collection = Array.isArray(raw) ? raw : recordValue(raw)?.items;
  const status = invalid ? retained ? "stale" : !projected ? "unavailable" : "degraded"
    : Array.isArray(collection) && collection.length === 0 ? "empty" : "fresh";
  return {
    endpoint: OBSERVATION_SOURCES[source], status, attemptedAt, receivedAt,
    lastReceivedAt: receivedAt ?? previous?.lastReceivedAt ?? null,
    lastValidatedAt: invalid ? previous?.lastValidatedAt ?? null : receivedAt,
    retained, displayedAt: retained ? previous?.displayedAt ?? null : projected ? receivedAt : null,
    retainedFields: [...retainedFields], issues: [...issues],
  };
}

/** Abort only unfinished reads; already settled independent sources survive a deadline. */
export function boundedSourceRead<T>(pending: Promise<T>, signal: AbortSignal, received: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false;
    const finish = () => {
      if (done) return false;
      done = true;
      signal.removeEventListener("abort", abort);
      return true;
    };
    const abort = () => { if (finish()) reject(signal.reason ?? new DOMException("poll cancelled", "AbortError")); };
    pending.then(value => { if (finish()) { received(); resolve(value); } }, error => { if (finish()) reject(error); });
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

/** Reject payloads that cannot safely be rendered. Missing legacy attribution
 * is still reported separately and may be shown with explicit missing labels.
 * No coercion of objects into cognitive claims or graph labels is permitted. */
export function unsafeProjectionIssues(source: ObservationSource, raw: unknown): string[] {
  const issues: string[] = [];
  const objects = ["health", "runner", "workingMemory", "organism", "selfState", "persistence"];
  const bare = ["organismCuriosity", "agencyActions", "quarantine"];
  const rows = objects.includes(source) ? [raw] : bare.includes(source) ? raw : recordValue(raw)?.items;
  if (!Array.isArray(rows)) return ["unsafe or unavailable collection"];
  const stringFields: Partial<Record<ObservationSource, string[]>> = {
    health: ["status","version","database","persistence"],
    signals: ["source_id"], evidence: ["claim","source_id"],
    beliefs: ["statement","state"], predictions: ["statement","status","belief_id"],
    edges: ["id","source","target","source_node_id","target_node_id","relation"],
    contradictions: ["status"], curiosity: ["title","status","linked_object_id","linked_object_type"],
    sources: ["name","kind","status"], approvals: ["state","action_id"],
    opportunities: ["title","status"], outcomes: ["prediction_id","action_id"],
    learningEvents: ["event_type","aggregate_id"], persistence: ["store"],
  };
  const requiredLabels: Partial<Record<ObservationSource, string[]>> = {
    beliefs: ["statement"], curiosity: ["title"], sources: ["name"], opportunities: ["title"],
  };
  rows.forEach((row, index) => {
    const obj = recordValue(row);
    // Existing relationship normalizers handle malformed individual records;
    // other collection types retain the previous source on malformed rows.
    if (!obj) {
      if (source !== "contradictions" && source !== "opportunities") issues.push(`${source}[${index}]: unsafe record`);
      return;
    }
    for (const field of stringFields[source] ?? []) {
      if (obj[field] != null && typeof obj[field] !== "string") issues.push(`${source}[${index}].${field}: unsafe non-string render value`);
    }
    for (const field of requiredLabels[source] ?? []) {
      if (!str(obj[field])) issues.push(`${source}[${index}].${field}: required render label absent`);
    }
    const numericFields: Partial<Record<ObservationSource, string[]>> = {
      runner: ["ticks","total_processed","working_memory_size"],
      workingMemory: ["size","capacity"],
      selfState: ["memory_pressure","contradiction_load"],
      beliefs: ["confidence"], evidence: ["reliability"], predictions: ["forecast_probability"],
      edges: ["weight","confidence"],
    };
    for (const field of numericFields[source] ?? []) {
      if (obj[field] != null && !num(obj[field])) issues.push(`${source}[${index}].${field}: unsafe nonnumeric value`);
    }
    if (source === "health") {
      const heartbeat = recordValue(obj.heartbeat);
      if (heartbeat?.ticks != null && !num(heartbeat.ticks)) issues.push("health.heartbeat.ticks: unsafe value");
    }
    if (source === "evidence" && obj.supports != null && !bool(obj.supports)) issues.push(`${source}[${index}].supports: unsafe stance`);
  });
  return issues;
}
