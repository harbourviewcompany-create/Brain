import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
const dir = mkdtempSync(path.join(tmpdir(), "foundation-contract-"));
try {
  execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "src/lib/operator-foundation.ts", "--outDir", dir, "--module", "esnext", "--target", "es2022", "--moduleResolution", "bundler", "--strict"], { stdio: "inherit" });
  await rename(path.join(dir, "operator-foundation.js"), path.join(dir, "operator-foundation.mjs"));
  const { decodeObservation, decodeReceipt } = await import(pathToFileURL(path.join(dir, "operator-foundation.mjs")).href);
  assert.equal(decodeObservation("health", { status: "ok", beliefs: 0 }).fields[4].value, "0");
  assert.throws(() => decodeObservation("health", { status: {} }));
  assert.throws(() => decodeObservation("health", { status: "ok", beliefs: -1 }));
  assert.throws(() => decodeObservation("evidence", { items: [{ id: "1", claim: "no provenance" }] }));
  assert.throws(() => decodeObservation("beliefs", { items: [{ id:"1", statement:"x", confidence:NaN, state:"hypothesis" }] }));
  const row = { id: "1", statement: "x", confidence: 0.5, state: "hypothesis" };
  assert.throws(() => decodeObservation("beliefs", { items: [row, row] }));
  assert.equal(decodeObservation("beliefs", { items: [] }).returned, 0);
  const large = decodeObservation("beliefs", { items: Array.from({ length: 60 }, (_, i) => ({ ...row, id: String(i) })), total: 70 });
  assert.equal(large.rows.length, 50); assert.equal(large.truncated, true); assert.equal(large.total,70);
  assert.equal(decodeObservation("working-memory", { size: null, capacity: null }).fields[0].value, "Not reported");
  assert.throws(() => decodeReceipt({ status: "accepted" }));
  assert.throws(() => decodeReceipt({ id:"1", status:"invented" }));
  assert.deepEqual(decodeReceipt({ id:"1",status:"pending" }), { id:"1",status:"pending" });
  console.log("Foundation runtime contract tests passed");
} finally { await rm(dir, { recursive: true, force: true }); }
