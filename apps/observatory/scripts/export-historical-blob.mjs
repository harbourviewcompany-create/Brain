/** One-shot exact private Blob export. No legacy runtime import, writes to
 * provider, or fallback. Run locally with the existing authorized credential,
 * not in a hosted application. Treat the exported file as sensitive.
 */
import { createHash } from "node:crypto";
import { open, link, unlink, mkdtemp, rmdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const KEY = "sovereign/snapshot-live.json";
export const MAX_BYTES = 64 * 1024 * 1024;

export async function collectExact(list, signal) {
  let cursor;
  let match;
  const seen = new Set();
  for (let i = 0; i < 20; i++) {
    const page = await list({ prefix: KEY, limit: 100, cursor, abortSignal: signal });
    if (!Array.isArray(page.blobs)) throw new Error("invalid_blob_listing");
    for (const item of page.blobs) {
      if (item.pathname !== KEY) continue;
      if (match) throw new Error("ambiguous_snapshot");
      match = item;
    }
    if (!page.hasMore) {
      if (!match) throw new Error("exact_snapshot_not_found");
      if (!Number.isSafeInteger(match.size) || match.size <= 0 || match.size > MAX_BYTES)
        throw new Error("snapshot_size_out_of_bounds");
      if (typeof match.url !== "string" || !match.url ||
          !Number.isFinite(match.uploadedAt?.getTime?.()))
        throw new Error("invalid_snapshot_metadata");
      return match;
    }
    if (!page.cursor || seen.has(page.cursor)) throw new Error("invalid_blob_cursor");
    seen.add(page.cursor);
    cursor = page.cursor;
  }
  throw new Error("blob_listing_limit");
}

export async function exportSnapshot({ list, get, output, signal }) {
  const item = await collectExact(list, signal);
  const result = await get(KEY, { access: "private", useCache: false, abortSignal: signal });
  if (!result || result.statusCode !== 200 || !result.stream ||
      result.blob?.pathname !== KEY || result.blob?.size !== item.size ||
      result.blob?.uploadedAt?.getTime?.() !== item.uploadedAt.getTime() ||
      result.blob?.url !== item.url || typeof result.blob?.etag !== "string" ||
      !result.blob.etag.trim()) {
    await result?.stream?.cancel().catch(() => {});
    throw new Error("snapshot_metadata_mismatch");
  }
  const etag = result.blob.etag;
  const temp = await mkdtemp(path.join(path.dirname(output), ".brain-blob-"));
  const staged = path.join(temp, "snapshot");
  let file;
  const hash = createHash("sha256");
  let bytes = 0;
  try {
    file = await open(staged, "wx", 0o600);
    for await (const chunk of result.stream) {
      bytes += chunk.byteLength;
      if (bytes > MAX_BYTES || bytes > item.size) throw new Error("snapshot_size_limit");
      hash.update(chunk);
      let offset = 0;
      while (offset < chunk.byteLength) {
        const { bytesWritten } = await file.write(chunk, offset, chunk.byteLength - offset);
        if (!bytesWritten) throw new Error("snapshot_write_failed");
        offset += bytesWritten;
      }
    }
    if (bytes !== item.size) throw new Error("snapshot_size_mismatch");
    await file.sync();
    await file.close();
    file = undefined;
    const after = await collectExact(list, signal);
    if (after.size !== item.size || after.uploadedAt.getTime() !== item.uploadedAt.getTime() ||
        after.url !== item.url) throw new Error("snapshot_changed");
    // A same-size overwrite can evade listing metadata. Require the provider
    // to confirm the downloaded entity tag before publishing the private copy.
    const confirmation = await get(KEY, { access: "private", useCache: false,
      ifNoneMatch: etag, abortSignal: signal });
    if (confirmation?.statusCode !== 304 || confirmation.blob?.etag !== etag ||
        confirmation.blob?.pathname !== KEY || confirmation.blob?.url !== item.url ||
        confirmation.stream !== null) {
      await confirmation?.stream?.cancel().catch(() => {});
      throw new Error("snapshot_generation_unconfirmed");
    }
    await link(staged, output);
    return { bytes, sha256: hash.digest("hex"), source: "legacy_private_blob",
      source_authority_verified: false, release_verdict: "HOLD" };
  } finally {
    await file?.close();
    await unlink(staged).catch(() => {});
    await rmdir(temp).catch(() => {});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3 || !process.env.BLOB_READ_WRITE_TOKEN?.trim())
      throw new Error("explicit_output_and_authorized_credential_required");
    const { list, get } = await import("@vercel/blob");
    const result = await exportSnapshot({ list, get, output: path.resolve(process.argv[2]),
      signal: AbortSignal.timeout(30000) });
    console.log(JSON.stringify(result));
  } catch {
    // Provider exceptions may embed secret URLs or credentials.
    console.error("historical_blob_export_failed; source not certified");
    process.exitCode = 2;
  }
}
