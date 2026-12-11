/** Byte-bounded UTF-8 JSON transport. No unbounded response.text() allocations. */
export class BodyLimitError extends Error {
  constructor() { super("body_limit_exceeded"); }
}

export async function readBoundedUtf8(body: ReadableStream<Uint8Array> | null, limit: number): Promise<string> {
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new RangeError("invalid_body_limit");
  if (!body) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const pieces: string[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw new BodyLimitError();
      pieces.push(decoder.decode(value, { stream: true }));
    }
    pieces.push(decoder.decode());
    return pieces.join("");
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export function declaredBodyTooLarge(headers: Headers, limit: number): boolean {
  const length = headers.get("content-length");
  if (length === null) return false;
  return !/^\d+$/.test(length) || Number(length) > limit;
}

export function jsonFailure(detail: string, status: number): Response {
  return Response.json({ detail }, { status, headers: { "cache-control": "no-store" } });
}

/** Keep operator authorization distinct from server-to-server credentials.
 * A Python upstream 401 must not be returned as an operator session failure.
 */
export function upstreamFailure(status: number): Response | null {
  if (status === 401) return jsonFailure("brain_upstream_identity_rejected", 502);
  if (status >= 500) return jsonFailure("brain_runtime_error", 502);
  return null;
}

export const MAX_OPERATOR_BODY = 256 * 1024;
export const MAX_LOGIN_BODY = 16 * 1024;
export const MAX_UPSTREAM_BODY = 4 * 1024 * 1024;
export const UPSTREAM_DEADLINE_MS = 10_000;
