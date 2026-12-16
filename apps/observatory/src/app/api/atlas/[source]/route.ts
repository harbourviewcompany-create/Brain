import { cookies } from "next/headers";
import { OPERATOR_COOKIE, operatorSessionConfig, verifySession } from "@/lib/operator-session";
import { ATLAS_SOURCES, isAtlasSource, MAX_BYTES, projectObservation } from "@/lib/atlas-contract";

export const dynamic = "force-dynamic";
const headers = { "cache-control": "private, no-store", "x-content-type-options": "nosniff" };
const fail = (status: number, detail: string) => Response.json({ detail }, { status, headers });

// Only an explicitly reviewed, read-only upstream may be selected. Never call
// the legacy sovereign kernel, which can initialize or advance cognitive state.
function authority(): URL | null {
  const configured = process.env.ATLAS_READ_ONLY_UPSTREAM?.trim();
  if (!configured || process.env.BRAIN_RUNTIME_MODE !== "upstream") return null;
  try {
    const url = new URL(configured);
    const brain = new URL(process.env.BRAIN_API_URL || "");
    const allowed = (process.env.BRAIN_API_ALLOWED_HOSTS || "").split(",").map(x => x.trim().toLowerCase());
    if (url.href !== brain.href || url.protocol !== "https:" || url.username || url.password || url.port ||
        url.search || url.hash || !allowed.includes(url.hostname) || url.hostname.endsWith(".railway.app")) return null;
    return url;
  } catch { return null; }
}
async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body || !response.headers.get("content-type")?.includes("application/json")) throw Error("invalid_content_type");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let count = 0, text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      count += value.byteLength;
      if (count > MAX_BYTES) throw Error("response_too_large");
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode()) as unknown;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export async function GET(request: Request, context: { params: Promise<{ source: string }> }) {
  const config = operatorSessionConfig();
  if (!config) return fail(503, "operator_auth_unconfigured");
  if (!await verifySession(config, (await cookies()).get(OPERATOR_COOKIE)?.value)) return fail(401, "operator_session_required");
  const { source } = await context.params;
  if (!isAtlasSource(source) || new URL(request.url).search) return fail(404, "source_not_allowed");
  const url = authority();
  const key = process.env.BRAIN_API_KEY?.trim();
  if (!url || !key) return fail(503, "read_only_authority_unavailable");
  const controller = new AbortController();
  const abort = () => controller.abort();
  request.signal.addEventListener("abort", abort, { once: true });
  if (request.signal.aborted) abort();
  const timer = setTimeout(abort, 8000);
  try {
    const response = await fetch(url.href.replace(/\/$/, "") + "/" + ATLAS_SOURCES[source].path, {
      method: "GET", headers: { accept: "application/json", "X-Brain-Api-Key": key },
      cache: "no-store", redirect: "error", signal: controller.signal,
    });
    if (!response.ok) { await response.body?.cancel(); return fail(502, "upstream_observation_unavailable"); }
    const raw = await boundedJson(response);
    return Response.json(projectObservation(source, raw, new Date().toISOString()), { headers });
  } catch { return fail(502, "observation_rejected_or_unavailable"); }
  finally { clearTimeout(timer); request.signal.removeEventListener("abort", abort); }
}
