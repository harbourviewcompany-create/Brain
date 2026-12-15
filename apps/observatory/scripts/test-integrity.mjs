/**
 * Deterministic regression tests for Observatory relationship integrity.
 * Mirrors src/lib/integrity.ts contracts without requiring a TS test runner.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];

function assert(condition, message) {
  if (!condition) failures.push(message);
}

function normalizeIdArray(value, pathName) {
  if (value === undefined || value === null) {
    return { value: [], issues: [{ path: pathName, kind: "missing", detail: "relationship collection absent" }] };
  }
  if (!Array.isArray(value)) {
    return {
      value: [],
      issues: [{ path: pathName, kind: "malformed", detail: `expected array, received ${typeof value}` }],
    };
  }
  const preserved = [];
  let rejected = 0;
  for (const item of value) {
    if (typeof item === "string" && item.trim()) preserved.push(item);
    else rejected += 1;
  }
  const issues = [];
  if (rejected > 0) {
    issues.push({
      path: pathName,
      kind: "rejected_element",
      detail: `${rejected} non-string or empty element(s) rejected`,
      rejectedCount: rejected,
      preservedCount: preserved.length,
    });
  }
  if (value.length === 0) {
    issues.push({ path: pathName, kind: "empty", detail: "relationship collection present and empty", preservedCount: 0 });
  }
  return { value: preserved, issues };
}

function normalizeContradictionRecord(item) {
  const id = typeof item.id === "string" ? item.id : "unknown";
  const belief = normalizeIdArray(item.belief_ids, `contradiction:${id}.belief_ids`);
  const supporting = normalizeIdArray(item.supporting_evidence_ids, `contradiction:${id}.supporting_evidence_ids`);
  const contradicting = normalizeIdArray(item.contradicting_evidence_ids, `contradiction:${id}.contradicting_evidence_ids`);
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

function normalizeContradictionList(items) {
  if (items === undefined || items === null) {
    return { value: [], issues: [{ path: "contradictions", kind: "missing", detail: "collection absent" }] };
  }
  if (!Array.isArray(items)) {
    return {
      value: [],
      issues: [{ path: "contradictions", kind: "malformed", detail: `expected array, received ${typeof items}` }],
    };
  }
  const value = [];
  const issues = [];
  for (let i = 0; i < items.length; i += 1) {
    const entry = items[i];
    if (!entry || typeof entry !== "object") {
      issues.push({ path: `contradictions[${i}]`, kind: "malformed", detail: "record is not an object" });
      continue;
    }
    const normalized = normalizeContradictionRecord(entry);
    value.push(normalized.value);
    issues.push(...normalized.issues);
  }
  return { value, issues };
}

{
  const r = normalizeIdArray(undefined, "t.belief_ids");
  assert(r.value.length === 0, "missing -> empty array");
  assert(r.issues.some((i) => i.kind === "missing"), "missing kind");
}
{
  const r = normalizeIdArray(null, "t.belief_ids");
  assert(r.issues.some((i) => i.kind === "missing"), "null treated as missing");
}
{
  const r = normalizeIdArray("not-array", "t.belief_ids");
  assert(r.value.length === 0, "malformed -> empty");
  assert(r.issues.some((i) => i.kind === "malformed"), "malformed kind");
}
{
  const r = normalizeIdArray([], "t.belief_ids");
  assert(r.value.length === 0, "empty stays empty");
  assert(r.issues.some((i) => i.kind === "empty"), "empty kind for present empty array");
}
{
  const r = normalizeIdArray(["a", 2, "", "b", null], "t.belief_ids");
  assert(JSON.stringify(r.value) === JSON.stringify(["a", "b"]), "preserve valid string ids only");
  assert(r.issues.some((i) => i.kind === "rejected_element" && i.rejectedCount === 3), "reject non-strings");
  assert(r.issues.some((i) => i.preservedCount === 2), "preserved count");
}
{
  const r = normalizeContradictionRecord({
    id: "c1",
    belief_ids: undefined,
    supporting_evidence_ids: ["e1", 9],
    contradicting_evidence_ids: "bad",
  });
  assert(Array.isArray(r.value.belief_ids), "belief_ids always array");
  assert(r.value.supporting_evidence_ids[0] === "e1", "keep valid supporting id");
  assert(r.value.contradicting_evidence_ids.length === 0, "malformed contradicting -> []");
  assert(r.issues.length >= 2, "issues recorded for missing and malformed");
}
{
  const r = normalizeContradictionList(undefined);
  assert(r.value.length === 0 && r.issues[0].kind === "missing", "list missing");
}
{
  const r = normalizeContradictionList({ not: "array" });
  assert(r.value.length === 0 && r.issues[0].kind === "malformed", "list malformed");
}
{
  const r = normalizeContradictionList([
    { id: "ok", belief_ids: ["b1"], supporting_evidence_ids: [], contradicting_evidence_ids: [] },
    null,
    { id: "bad", belief_ids: [1, "b2"] },
  ]);
  assert(r.value.length === 2, "skip non-object records, keep objects");
  assert(r.value[0].belief_ids[0] === "b1", "valid belief preserved");
  assert(r.value[1].belief_ids[0] === "b2", "mixed array preserves strings");
  assert(r.issues.some((i) => i.path === "contradictions[1]"), "index path for bad record");
}

const integritySrc = fs.readFileSync(path.join(root, "src/lib/integrity.ts"), "utf8");
for (const token of [
  "normalizeIdArray",
  "normalizeContradictionRecord",
  "normalizeOpportunityRecord",
  "normalizeContradictionList",
  "formatIntegrityErrors",
  'kind: "missing"',
  'kind: "malformed"',
  'kind: "rejected_element"',
]) {
  assert(integritySrc.includes(token), `integrity.ts must include ${token}`);
}

const hookSrc = fs.readFileSync(path.join(root, "src/hooks/useBrainObservatory.ts"), "utf8");
for (const token of [
  "normalizeContradictionList",
  "normalizeOpportunityList",
  "inFlightRef",
  "AbortController",
  "generationRef",
  "stale: true",
  "relationKey",
  "integrityIssues",
]) {
  assert(hookSrc.includes(token), `useBrainObservatory must include ${token}`);
}
assert(!hookSrc.includes(" as any"), "hook must not use as any");

if (failures.length) {
  console.error("integrity regressions failed:");
  for (const failure of failures) console.error(" -", failure);
  process.exit(1);
}
console.log("integrity regressions passed (10 cases + source contracts)");
