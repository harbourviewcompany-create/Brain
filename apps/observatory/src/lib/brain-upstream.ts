import { getVercelOidcToken } from "@vercel/oidc";
import { handleSovereign } from "@/lib/sovereign-brain";
import { resolveRuntimeAuthority } from "@/lib/runtime-authority";
import { safeRuntimeSegments } from "@/lib/operator-session";
import { readBoundedUtf8, declaredBodyTooLarge, jsonFailure, MAX_UPSTREAM_BODY, UPSTREAM_DEADLINE_MS, upstreamFailure } from "@/lib/bounded-http";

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
  "working-memory", "learning-events", "cognitive-activity", "opportunities", "approvals", "contradictions",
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
  init: { method: string; headers?: Headers; body?: string | null; search?: string; signal?: AbortSignal },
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
  // A failed or timed-out mutation may have reached the runtime. Never retry it here.
  const deadline = AbortSignal.timeout(UPSTREAM_DEADLINE_MS);
  const signal = init.signal ? AbortSignal.any([deadline, init.signal]) : deadline;
  try {
    const upstream = await fetch(url, { method: init.method, headers, body: init.method === "GET" || init.method === "HEAD" ? undefined : init.body, cache: "no-store", redirect: "error", signal });
    const failure = upstreamFailure(upstream.status);
    if (failure) {
      void upstream.body?.cancel().catch(() => {});
      return failure;
    }
    if (declaredBodyTooLarge(upstream.headers, MAX_UPSTREAM_BODY)) {
      void upstream.body?.cancel().catch(() => {});
      return jsonFailure("brain_response_limit_exceeded", 502);
    }
    if (upstream.status === 204 || upstream.status === 205 || upstream.status === 304 || init.method === "HEAD") {
      void upstream.body?.cancel().catch(() => {});
      return new Response(null, { status: upstream.status, headers: { "cache-control": "no-store" } });
    }
    const ct = upstream.headers.get("content-type") || "";
    if (!/^application\/(?:json|[a-z0-9.+-]+\+json)(?:\s*;|$)/i.test(ct)) {
      void upstream.body?.cancel().catch(() => {});
      return jsonFailure("brain_response_not_json", 502);
    }
    const text = await readBoundedUtf8(upstream.body, MAX_UPSTREAM_BODY);
    try { JSON.parse(text); } catch { return jsonFailure("brain_response_invalid_json", 502); }
    return new Response(text, { status: upstream.status, headers: {
      "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff",
    } });
  } catch {
    return jsonFailure(signal.aborted ? "brain_request_interrupted" : "brain_transport_failed", signal.aborted ? 504 : 502);
  }
}
