import { proxyToBrain, runtimeAuthority, upstreamKeyConfigured } from "@/lib/brain-upstream";

import { authorizeOperatorRequest } from "@/lib/operator-session";

export const dynamic = "force-dynamic";

/** Diagnostic reads use the same authenticated, non-redirecting BFF boundary. */
export async function GET(request: Request) {
  const denied = await authorizeOperatorRequest(request);
  if (denied) return denied;
  const authority = runtimeAuthority();
  const keyConfigured = upstreamKeyConfigured();
  const hdr = { "cache-control": "no-store" };
  if (authority.kind === "unavailable") {
    return Response.json({
      bff: "unavailable", mode: "unavailable", upstream_base: "",
      brain_api_key_configured: keyConfigured, upstream_health_ok: false,
      upstream_health: null, sample_authed_beliefs: null, fix: authority.reason,
    }, { status: 503, headers: hdr });
  }
  let upstreamHealth: unknown = null;
  let upstreamHealthOk = false;
  let sampleAuthed: { status: number; detail?: string } | null = null;
  try {
    const response = await proxyToBrain(["health"], { method: "GET" });
    upstreamHealthOk = response.ok;
    upstreamHealth = await response.json().catch(() => null);
    const sample = await proxyToBrain(["beliefs"], { method: "GET" });
    sampleAuthed = { status: sample.status };
  } catch {
    // Do not disclose credentials, URLs from exceptions, or response bodies.
    upstreamHealthOk = false;
  }
  const protectedReadOk = sampleAuthed !== null && sampleAuthed.status >= 200 && sampleAuthed.status < 300;
  const ready = upstreamHealthOk && protectedReadOk;
  return Response.json({
    bff: ready ? "ok" : "degraded",
    mode: authority.kind === "python" ? "upstream" : "sovereign",
    runtime_authority: authority.kind,
    upstream_base: authority.kind === "python" ? authority.base : "",
    brain_api_key_configured: keyConfigured,
    upstream_health_ok: upstreamHealthOk,
    upstream_health: upstreamHealth,
    sample_authed_beliefs: sampleAuthed,
    fix: ready ? null : "Verify the explicitly selected runtime and protected API identity.",
  }, { headers: hdr });
}
