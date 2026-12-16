import { runtimeAuthority, upstreamKeyConfigured, proxyToBrain } from "@/lib/brain-upstream";
import { persistenceStatus } from "@/lib/sovereign-persist";

export const dynamic = "force-dynamic";

/** Report configured authority without generating cognition, seeding, or writing snapshots. */
export async function GET() {
  const authority = runtimeAuthority();
  const headers = { "cache-control": "no-store" };
  if (authority.mode === "blocked") {
    return Response.json({ bff: "blocked", mode: "blocked", upstream_base: "", brain_api_key_configured: upstreamKeyConfigured(), upstream_health_ok: false, sample_authed_beliefs: null, fix: authority.reason }, { status: 503, headers });
  }
  if (authority.mode === "sovereign") {
    const persist = persistenceStatus();
    return Response.json({
      bff: "ok", mode: "sovereign", upstream_base: "", brain_api_key_configured: upstreamKeyConfigured(),
      upstream_health_ok: false, upstream_health: null, sample_authed_beliefs: null,
      sovereign: { persistence: persist.mode, persistence_configured: persist.urlConfigured || persist.blobConfigured, persistence_ready: persist.ready },
      historical_memory_verified: false,
      fix: "Sovereign mode selected. Historical memory ownership and restoration must be independently verified; this read does not initialize or advance cognition.",
    }, { headers });
  }
  let healthOk = false;
  let health: unknown = null;
  let sample: { status: number; detail?: string } | null = null;
  try {
    const response = await proxyToBrain(["health"], { method: "GET" });
    healthOk = response.ok;
    health = await response.json().catch(() => null);
  } catch { healthOk = false; }
  try {
    const response = await proxyToBrain(["beliefs"], { method: "GET" });
    sample = { status: response.status };
  } catch { sample = { status: 0, detail: "upstream_read_failed" }; }
  return Response.json({
    bff: "ok", mode: "upstream", upstream_base: authority.base, brain_api_key_configured: upstreamKeyConfigured(),
    upstream_health_ok: healthOk, upstream_health: health, sample_authed_beliefs: sample,
    historical_memory_verified: false,
    fix: healthOk && sample?.status === 200 ? "Authorized upstream reads succeeded; historical memory identity remains unverified." : "Restore the configured upstream authority and authentication.",
  }, { headers });
}
