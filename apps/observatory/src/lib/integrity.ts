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
  supporting_evidence_ids?: unknown;
  contradicting_evidence_ids?: unknown;
  [key: string]: unknown;
}

export interface OpportunityLike {
  id?: string;
  belief_ids?: unknown;
  [key: string]: unknown;
}

export function normalizeContradictionRecord<T extends ContradictionLike>(
  item: T
): NormalizeResult<T> {
  const id = typeof item.id === "string" ? item.id : "unknown";
  const belief = normalizeIdArray(item.belief_ids, `contradiction:${id}.belief_ids`);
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
    if (!entry || typeof entry !== "object") {
      issues.push({
        path: `${path}[${i}]`,
        kind: "malformed",
        detail: "record is not an object",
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
    if (!entry || typeof entry !== "object") {
      issues.push({
        path: `${path}[${i}]`,
        kind: "malformed",
        detail: "record is not an object",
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
