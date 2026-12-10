/** Explicit runtime authority. Never infer identity from missing credentials. */
type Environment = Record<string, string | undefined>;
export type RuntimeAuthority =
  | { kind: "python"; base: string }
  | { kind: "sovereign_fixture" }
  | { kind: "unavailable"; reason: string };

const SOVEREIGN_REMOTE_KEYS = [
  "DATABASE_URL", "BRAIN_WORKER_DATABASE_URL", "POSTGRES_URL",
  "POSTGRES_PRISMA_URL", "POSTGRES_URL_NON_POOLING", "NEON_DATABASE_URL",
  "BLOB_READ_WRITE_TOKEN",
];

function allowedUpstreamHosts(env: Environment): Set<string> {
  return new Set((env.BRAIN_API_ALLOWED_HOSTS || "").split(",")
    .map((host) => host.trim().toLowerCase()).filter(Boolean));
}

export function resolveRuntimeAuthority(env: Environment): RuntimeAuthority {
  const mode = (env.BRAIN_RUNTIME_MODE || "").trim().toLowerCase();
  const configured = (env.BRAIN_API_URL || "").trim();
  if (mode === "sovereign_fixture") {
    if (configured || SOVEREIGN_REMOTE_KEYS.some((key) => Boolean(env[key]?.trim()))) {
      return { kind: "unavailable", reason: "fixture_remote_state_forbidden" };
    }
    if (env.VERCEL_ENV === "production") {
      return { kind: "unavailable", reason: "fixture_production_forbidden" };
    }
    return { kind: "sovereign_fixture" };
  }
  if (mode !== "python") return { kind: "unavailable", reason: "explicit_runtime_mode_required" };
  if (!configured) return { kind: "unavailable", reason: "python_upstream_required" };
  let parsed: URL;
  try { parsed = new URL(configured); } catch {
    return { kind: "unavailable", reason: "python_upstream_invalid" };
  }
  const hostname = parsed.hostname.toLowerCase();
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port
      || parsed.search || parsed.hash || hostname.endsWith(".railway.app") || hostname.endsWith(".fly.dev")) {
    return { kind: "unavailable", reason: "python_upstream_invalid" };
  }
  const allowed = allowedUpstreamHosts(env);
  if (!allowed.has(hostname)) return { kind: "unavailable", reason: "python_upstream_not_allowlisted" };
  return { kind: "python", base: parsed.origin + parsed.pathname.replace(/\/$/, "") };
}
