import { getVercelOidcToken } from "@vercel/oidc";
import { handleSovereign } from "@/lib/sovereign-brain";

export type RuntimeAuthority =
  | { mode: "upstream"; base: string }
  | { mode: "sovereign"; base: "" }
  | { mode: "blocked"; base: ""; reason: string };

/** Never reinterpret a rejected configured source as another Brain. */
export function resolveRuntimeAuthority(env: Record<string, string | undefined>): RuntimeAuthority {
  const configured = (env.BRAIN_API_URL || "").trim().replace(/\/$/, "");
  const requested = (env.BRAIN_RUNTIME_MODE || "").trim().toLowerCase();
  const blocked = (reason: string): RuntimeAuthority => ({ mode: "blocked", base: "", reason });
  if (requested && requested !== "upstream" && requested !== "sovereign") return blocked("runtime_mode_invalid");
  if (!configured) {
    if (requested === "upstream") return blocked("upstream_url_missing");
    if ((env.VERCEL === "1" || env.NODE_ENV === "production") && requested !== "sovereign" && env.OBSERVATORY_ISOLATED_TEST !== "1") {
      return blocked("runtime_authority_not_selected");
    }
    // The isolated CI exception must never be usable on a Vercel deployment.
    if (env.VERCEL === "1" && requested !== "sovereign") return blocked("runtime_authority_not_selected");
    return { mode: "sovereign", base: "" };
  }
  if (requested === "sovereign") return blocked("conflicting_runtime_authorities");
  let parsed: URL;
  try { parsed = new URL(configured); } catch { return blocked("upstream_url_invalid"); }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash) return blocked("upstream_url_invalid");
  // Railway origins are unsupported upstreams under the zero-cost policy.
  if (parsed.hostname.toLowerCase().endsWith(".railway.app")) return blocked("upstream_provider_unsupported");
  const allowedUpstreamHosts = new Set((env.BRAIN_API_ALLOWED_HOSTS || "").split(",").map(host => host.trim().toLowerCase()).filter(Boolean));
  if (!allowedUpstreamHosts.has(parsed.hostname.toLowerCase())) return blocked("upstream_hostname_not_allowed");
  return { mode: "upstream", base: parsed.origin + parsed.pathname.replace(/\/$/, "") };
}
export function runtimeAuthority(): RuntimeAuthority { return resolveRuntimeAuthority(process.env); }
export function upstreamBase(): string { return runtimeAuthority().base; }
export function upstreamApiKey(): string { return (process.env.BRAIN_API_KEY || "").trim(); }
export function upstreamKeyConfigured(): boolean { return Boolean(upstreamApiKey()); }
export function upstreamConfigured(): boolean { return runtimeAuthority().mode === "upstream"; }
export function sovereignMode(): boolean { return runtimeAuthority().mode === "sovereign"; }

function upstreamAcceptsOidc(): boolean {
  const configured = (process.env.BRAIN_UPSTREAM_ACCEPTS_OIDC || "").trim().toLowerCase();
  return configured !== "false";
}

async function upstreamVercelOidcToken(): Promise<string> {
  if (!process.env.VERCEL || !upstreamAcceptsOidc()) return "";
  try { return (await getVercelOidcToken()) || ""; } catch { return ""; }
}

const PUBLIC_UPSTREAM_PATHS = new Set(["health", "ready"]);

const ALLOWED_PREFIXES = [
  "health", "ready", "beliefs", "learn", "predictions", "signals", "evidence",
  "working-memory", "learning-events", "opportunities", "approvals", "contradictions",
  "curiosity", "sources", "outcomes", "formula-runs", "acceptance-reports", "edges",
  "tick", "runner", "money-lanes", "revenue-signals", "revenue-experiments",
  "daily-revenue-report", "organism", "explain", "snapshot",
] as const;

export function isAllowedUpstreamPath(pathSegments: string[]): boolean {
  if (pathSegments.length === 0) return false;
  return ALLOWED_PREFIXES.some((p) => p === pathSegments[0]);
}

export async function proxyToBrain(
  pathSegments: string[],
  init: { method: string; headers?: Headers; body?: string | null; search?: string },
): Promise<Response> {
  if (!isAllowedUpstreamPath(pathSegments)) {
    return Response.json({ detail: "path_not_allowed" }, { status: 404 });
  }
  const authority = runtimeAuthority();
  if (authority.mode === "blocked") {
    return Response.json({ detail: "brain_runtime_authority_unavailable", reason: authority.reason }, { status: 503, headers: { "cache-control": "no-store", "x-brain-runtime-mode": "blocked" } });
  }
  const base = authority.base;
  if (authority.mode === "sovereign") {
    const local = await handleSovereign(pathSegments, init.method, init.body);
    if (local) {
      const headers = new Headers(local.headers);
      headers.set("x-brain-runtime-mode", "sovereign");
      return new Response(local.body, { status: local.status, headers });
    }
    return Response.json({ detail: "sovereign_path_not_implemented", mode: "sovereign", path: pathSegments.join("/") }, { status: 404, headers: { "cache-control": "no-store" } });
  }
  const [oidcToken, key] = await Promise.all([upstreamVercelOidcToken(), Promise.resolve(upstreamApiKey())]);
  const isPublic = PUBLIC_UPSTREAM_PATHS.has(pathSegments[0]);
  if (!oidcToken && !key && !isPublic) {
    return Response.json({ detail: "brain_bff_upstream_identity_unavailable", hint: "Restore the authorized upstream identity. Do not switch memory sources to bypass authentication." }, { status: 503, headers: { "cache-control": "no-store" } });
  }
  const path = "/" + pathSegments.map(encodeURIComponent).join("/");
  const url = `${base}${path}${init.search || ""}`;
  const headers: Record<string, string> = { accept: "application/json" };
  const contentType = init.headers?.get("content-type");
  if (contentType) headers["content-type"] = contentType;
  if (oidcToken) headers.authorization = `Bearer ${oidcToken}`;
  if (key) headers["X-Brain-Api-Key"] = key;
  const upstream = await fetch(url, { method: init.method, headers, body: init.method === "GET" || init.method === "HEAD" ? undefined : init.body, cache: "no-store", redirect: "manual" });
  if (upstream.status >= 300 && upstream.status < 400) {
    return Response.json({ detail: "brain_runtime_redirect_rejected" }, { status: 502, headers: { "cache-control": "no-store", "x-brain-runtime-mode": "upstream" } });
  }
  const text = await upstream.text();
  const outHeaders = new Headers();
  const ct = upstream.headers.get("content-type");
  if (ct) outHeaders.set("content-type", ct);
  outHeaders.set("cache-control", "no-store");
  outHeaders.set("x-brain-runtime-mode", "upstream");
  return new Response(text, { status: upstream.status, statusText: upstream.statusText, headers: outHeaders });
}
