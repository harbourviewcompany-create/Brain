import { getVercelOidcToken } from "@vercel/oidc";
import { handleSovereign } from "@/lib/sovereign-brain";
import { resolveRuntimeAuthority } from "@/lib/runtime-authority";
import { safeRuntimeSegments } from "@/lib/operator-session";

export function runtimeAuthority() { return resolveRuntimeAuthority(process.env); }
export function upstreamBase(): string {
  const mode = runtimeAuthority();
  return mode.kind === "python" ? mode.base : "";
}
export function upstreamApiKey(): string { return (process.env.BRAIN_API_KEY || "").trim(); }
export function upstreamKeyConfigured(): boolean { return Boolean(upstreamApiKey()); }
export function upstreamConfigured(): boolean { return runtimeAuthority().kind === "python"; }
export function sovereignMode(): boolean { return runtimeAuthority().kind === "sovereign_fixture"; }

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
  if (!safeRuntimeSegments(pathSegments)) return false;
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
  if (authority.kind === "unavailable") {
    return Response.json({ detail: "brain_runtime_unavailable", reason: authority.reason }, { status: 503, headers: { "cache-control": "no-store" } });
  }
  if (authority.kind === "sovereign_fixture") {
    const local = await handleSovereign(pathSegments, init.method, init.body);
    if (local) return local;
    return Response.json({ detail: "sovereign_path_not_implemented", mode: "sovereign", path: pathSegments.join("/") }, { status: 404, headers: { "cache-control": "no-store" } });
  }
  const base = authority.base;
  const [oidcToken, key] = await Promise.all([upstreamVercelOidcToken(), Promise.resolve(upstreamApiKey())]);
  const isPublic = PUBLIC_UPSTREAM_PATHS.has(pathSegments[0]);
  if (!oidcToken && !key && !isPublic) {
    return Response.json({ detail: "brain_bff_upstream_identity_unavailable", hint: "Configure the authorized Python API identity; no runtime fallback is permitted." }, { status: 503, headers: { "cache-control": "no-store" } });
  }
  const path = "/" + pathSegments.map(encodeURIComponent).join("/");
  const url = `${base}${path}${init.search || ""}`;
  const headers: Record<string, string> = { accept: "application/json" };
  const contentType = init.headers?.get("content-type");
  if (contentType) headers["content-type"] = contentType;
  if (oidcToken) headers.authorization = `Bearer ${oidcToken}`;
  if (key) headers["X-Brain-Api-Key"] = key;
  const upstream = await fetch(url, { method: init.method, headers, body: init.method === "GET" || init.method === "HEAD" ? undefined : init.body, cache: "no-store", redirect: "error" });
  const text = await upstream.text();
  const outHeaders = new Headers();
  const ct = upstream.headers.get("content-type");
  if (ct) outHeaders.set("content-type", ct);
  outHeaders.set("cache-control", "no-store");
  return new Response(text, { status: upstream.status, statusText: upstream.statusText, headers: outHeaders });
}
