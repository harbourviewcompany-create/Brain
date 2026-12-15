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
