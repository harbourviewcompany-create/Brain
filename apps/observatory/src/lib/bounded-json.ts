/** Bound bytes before buffering or decoding; never rely on Content-Length. */
export async function readBoundedJson(request: Request, maxBytes: number): Promise<unknown> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw Error("invalid_body_budget");
  const reader = request.body?.getReader();
  if (!reader) throw Error("missing_body");
  const bytes = new Uint8Array(maxBytes);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > maxBytes - size) {
        // Best-effort cancellation must not delay rejecting an oversized request.
        void reader.cancel("body_limit").catch(() => {});
        throw Error("body_limit");
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
}
