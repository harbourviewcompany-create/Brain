import { historicalSelection, verifiedHistoricalPayload } from "./historical-memory";
import type { SnapshotPayload } from "./sovereign-persist";
import { projectObservation, type AtlasSource, type Observation } from "./atlas-contract";

export const ORIGINAL_BLOB_PATH = "sovereign/snapshot-live.json";
export const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;
type Env = Record<string, string | undefined>;
export type AtlasAuthority =
  | { mode: "blocked" }
  | { mode: "archive"; sha256: string; identity: string; token: string }
  | { mode: "upstream"; url: URL; key: string };

// These endpoints still require explicit per-deployment read certification.
// Compatibility placeholders and synthesized source records are not accepted.
const eligible = new Set<AtlasSource>(["health","runner","signals","events","beliefs","evidence","predictions","outcomes","curiosity"]);
export function selectAtlasAuthority(env: Env, source: AtlasSource): AtlasAuthority {
  const blocked = { mode: "blocked" } as const;
  if (env.ATLAS_AUTHORITY_MODE === "historical-blob") {
    const selection = historicalSelection(env);
    const identity = env.ATLAS_EXPECTED_BRAIN_IDENTITY?.trim();
    const token = env.BLOB_READ_WRITE_TOKEN?.trim();
    if (selection?.source !== "blob" || !identity || !token || env.ATLAS_READ_ONLY_UPSTREAM) return blocked;
    if (!["runner","signals","events","beliefs","evidence","predictions","outcomes","curiosity"].includes(source)) return blocked;
    return { mode: "archive", sha256: selection.sha256, identity, token };
  }
  if (env.ATLAS_AUTHORITY_MODE !== "upstream" || env.BRAIN_RUNTIME_MODE !== "upstream" || !eligible.has(source)) return blocked;
  const reviewed = (env.ATLAS_CERTIFIED_READ_SOURCES || "").split(",").map(x => x.trim());
  const key = env.ATLAS_READ_ONLY_API_KEY?.trim();
  if (!reviewed.includes(source) || !key || key === env.BRAIN_API_KEY?.trim()) return blocked;
  try {
    const url = new URL(env.ATLAS_READ_ONLY_UPSTREAM || "");
    const brain = new URL(env.BRAIN_API_URL || "");
    const hosts = (env.BRAIN_API_ALLOWED_HOSTS || "").split(",").map(x => x.trim().toLowerCase());
    if (url.href !== brain.href || url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash || !hosts.includes(url.hostname) || url.hostname.endsWith(".railway.app")) return blocked;
    return { mode: "upstream", url, key };
  } catch { return blocked; }
}

export function verifyAtlasArchive(raw: unknown, anchor: { sha256: string; identity: string }): SnapshotPayload {
  const snapshot = verifiedHistoricalPayload(raw, { source: "blob", sha256: anchor.sha256 });
  if (!snapshot || snapshot.identityDigest !== anchor.identity) throw Error("archive_identity_or_digest_mismatch");
  return snapshot;
}

export function projectAtlasArchive(source: AtlasSource, raw: unknown, anchor: { sha256: string; identity: string }, receivedAt: string): Observation {
  const s = verifyAtlasArchive(raw, anchor);
  let payload: unknown;
  switch(source) {
    case "runner": payload = {ticks:s.ticks,total_processed:s.processed,working_memory_size:s.wm.length}; break;
    case "signals": payload = {items:s.signals}; break;
    case "events": payload = {items:s.learning}; break;
    case "beliefs": payload = {items:s.beliefs}; break;
    case "evidence": payload = {items:s.evidence}; break;
    case "predictions": payload = {items:s.predictions}; break;
    case "outcomes": payload = {items:s.outcomes}; break;
    case "curiosity": payload = {items:s.curiosity}; break;
    default: throw Error("archive_source_unavailable");
  }
  return { ...projectObservation(source,payload,receivedAt), origin:"historical-snapshot", snapshotSha256:anchor.sha256 };
}
