import { cookies } from "next/headers";
import { get } from "@vercel/blob";
import { selectAtlasAuthority, projectAtlasArchive, ORIGINAL_BLOB_PATH, MAX_ARCHIVE_BYTES } from "@/lib/atlas-authority";
import { hostedOperatorAccess, OPERATOR_COOKIE, operatorSessionConfig, verifySession } from "@/lib/operator-session";
import { ATLAS_SOURCES, isAtlasSource, MAX_BYTES, projectObservation } from "@/lib/atlas-contract";

export const dynamic = "force-dynamic";
const headers = { "cache-control": "private, no-store", "x-content-type-options": "nosniff" };
const fail = (status: number, detail: string) => Response.json({ detail }, { status, headers });

async function boundedJson(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<unknown> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let count = 0, text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      count += value.byteLength;
      if (count > maxBytes) throw Error("response_too_large");
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode()) as unknown;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export async function GET(request: Request, context: { params: Promise<{ source: string }> }) {
  if (!hostedOperatorAccess()) {
    const config = operatorSessionConfig();
    if (!config) return fail(503, "operator_auth_unconfigured");
    if (!await verifySession(config, (await cookies()).get(OPERATOR_COOKIE)?.value)) return fail(401, "operator_session_required");
  }
  const { source } = await context.params;
  if (!isAtlasSource(source) || new URL(request.url).search) return fail(404, "source_not_allowed");
  const authority = selectAtlasAuthority(process.env, source);
  if (authority.mode === "blocked") return fail(503, "read_only_authority_unavailable");
  const controller = new AbortController();
  const abort = () => controller.abort();
  request.signal.addEventListener("abort", abort, { once: true });
  if (request.signal.aborted) abort();
  const timer = setTimeout(abort, 8000);
  try {
    if (authority.mode === "archive") {
      const blob = await get(ORIGINAL_BLOB_PATH, { access: "private", token: authority.token, abortSignal: controller.signal });
      if (!blob || blob.statusCode !== 200 || !blob.stream) return fail(503, "historical_archive_unavailable");
      if (blob.blob.pathname !== ORIGINAL_BLOB_PATH) { await blob.stream.cancel(); return fail(502, "archive_path_mismatch"); }
      const raw = await boundedJson(blob.stream, MAX_ARCHIVE_BYTES);
      return Response.json(projectAtlasArchive(source, raw, authority, new Date().toISOString()), { headers });
    }
    const response = await fetch(authority.url.href.replace(/\/$/, "") + "/" + ATLAS_SOURCES[source].path, {
      method: "GET", headers: { accept: "application/json", "X-Brain-Api-Key": authority.key },
      cache: "no-store", redirect: "error", signal: controller.signal,
    });
    if (!response.ok) { await response.body?.cancel(); return fail(502, "upstream_observation_unavailable"); }
    if (!response.body || !response.headers.get("content-type")?.includes("application/json")) { await response.body?.cancel(); return fail(502, "invalid_content_type"); }
    const raw = await boundedJson(response.body, MAX_BYTES);
    return Response.json(projectObservation(source, raw, new Date().toISOString()), { headers });
  } catch { return fail(502, "observation_rejected_or_unavailable"); }
  finally { clearTimeout(timer); request.signal.removeEventListener("abort", abort); }
}
