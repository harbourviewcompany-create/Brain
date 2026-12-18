import { createHash } from "node:crypto";
import type { SnapshotPayload } from "./sovereign-persist";

export type HistoricalSource = "postgres" | "blob";
export type HistoricalSelection = { source: HistoricalSource; sha256: string; rawSha256?: string };

export function historicalSelection(env: Record<string, string | undefined>): HistoricalSelection | null {
  const source = env.BRAIN_SOVEREIGN_MEMORY_SOURCE;
  const sha256 = (env.BRAIN_SOVEREIGN_MEMORY_SHA256 ?? "").trim().toLowerCase();
  const rawSha256 = (env.BRAIN_SOVEREIGN_MEMORY_RAW_SHA256 ?? "").trim().toLowerCase();
  if ((source !== "postgres" && source !== "blob") || !/^[a-f0-9]{64}$/.test(sha256)) return null;
  if (rawSha256 && (source !== "blob" || !/^[a-f0-9]{64}$/.test(rawSha256))) return null;
  return rawSha256 ? { source, sha256, rawSha256 } : { source, sha256 };
}
/** The immutable recovery path is derived from a validated digest, never a caller-supplied URL. */
export function historicalCheckpointPath(selection: HistoricalSelection): string | null {
  return selection.source === "blob" && /^[a-f0-9]{64}$/.test(selection.rawSha256 ?? "")
    ? `sovereign/recovery-checkpoints/sha256-${selection.rawSha256}.json` : null;
}

export function verifyCheckpointBytes(bytes: Uint8Array, selection: HistoricalSelection): SnapshotPayload | null {
  if (!historicalCheckpointPath(selection) || bytes.length === 0 || bytes.length > 1048576) return null;
  if (createHash("sha256").update(bytes).digest("hex") !== selection.rawSha256) return null;
  try {
    return verifiedHistoricalPayload(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)), selection);
  } catch { return null; }
}
const persistenceKeys = ["DATABASE_URL","BRAIN_WORKER_DATABASE_URL","POSTGRES_URL","POSTGRES_PRISMA_URL","POSTGRES_URL_NON_POOLING","NEON_DATABASE_URL","BLOB_READ_WRITE_TOKEN"];
export function isolatedKernelAllowed(env: Record<string, string | undefined>): boolean {
  return env.VERCEL !== "1" && (env.OBSERVATORY_ISOLATED_TEST === "1" || env.NODE_ENV !== "production") &&
    !persistenceKeys.some(key => Boolean(env[key]?.trim()));
}
function canonical(input: unknown): unknown {
  if (Array.isArray(input)) return input.map(canonical);
  if (input !== null && typeof input === "object") return Object.fromEntries(Object.entries(input).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([key,value]) => [key,canonical(value)]));
  return input;
}
export function historicalDigest(input: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonical(input))).digest("hex");
}
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const string = (value: unknown): value is string => typeof value === "string";
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(string);
export function isHistoricalPayload(value: unknown): value is SnapshotPayload {
  if (!record(value)) return false;
  for (const key of ["version","identityDigest","phase","lastDelta","selfPhase"]) if (!string(value[key]) || !String(value[key]).trim()) return false;
  if (!["wake","attend","revise","predict","dream","rest"].includes(String(value.phase))) return false;
  for (const key of ["ticks","processed"]) if (!finite(value[key]) || !Number.isSafeInteger(value[key]) || Number(value[key]) < 0) return false;
  for (const key of ["sleepPressure","stress"]) if (!finite(value[key])) return false;
  if (value.focus !== null && !string(value.focus)) return false;
  if (!strings(value.goals) || !strings(value.wm)) return false;
  if (value.lastCycle !== null && !record(value.lastCycle)) return false;
  if (value.goalLock !== null && (!record(value.goalLock) || !string(value.goalLock.content) || !finite(value.goalLock.untilTick))) return false;
  for (const key of ["beliefs","evidence","predictions","outcomes","signals","contradictions","curiosity","learning","edges"]) {
    const rows = value[key];
    if (!Array.isArray(rows) || !rows.every(record)) return false;
    const ids = rows.map(row => row.id);
    if (["beliefs","evidence","predictions"].includes(key) && (!ids.every(id => string(id) && id.length > 0) || new Set(ids).size !== ids.length)) return false;
  }
  const beliefs = value.beliefs as Record<string, unknown>[];
  if (!beliefs.length || !beliefs.every(b => string(b.statement) && finite(b.confidence) && string(b.state))) return false;
  return true;
}
export function verifiedHistoricalPayload(value: unknown, selection: HistoricalSelection): SnapshotPayload | null {
  return isHistoricalPayload(value) && historicalDigest(value) === selection.sha256 ? value : null;
}
/** All concurrent callers share one restoration attempt. Failure remains retryable
 * without publishing a seed or permitting writes. */
export function historicalHydrator<T>(load: () => Promise<T | null>, apply: (value: T) => void) {
  let pending: Promise<boolean> | null = null;
  let ready = false;
  return (): Promise<boolean> => {
    if (ready) return Promise.resolve(true);
    if (pending) return pending;
    pending = Promise.resolve().then(load).then(value => {
      if (value === null) return false;
      apply(value);
      ready = true;
      return true;
    }).catch(() => false).finally(() => { pending = null; });
    return pending;
  };
}
