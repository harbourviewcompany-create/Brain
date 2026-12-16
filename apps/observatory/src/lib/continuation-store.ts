/** Separate private continuation journal; never writes to the historical root. */
import { get, put } from "@vercel/blob";
import { historicalCheckpointPath, historicalSelection, historicalDigest } from "./historical-memory";
import { loadHistoricalSnapshot } from "./sovereign-persist";
import { emptyJournal, nextCycle, verifyJournal, MAX_JOURNAL_BYTES, type ContinuationJournal } from "./cognitive-continuation";

export function continuationEnabled(env: Record<string,string|undefined> = process.env): boolean {
  return env.BRAIN_CONTINUATION_MODE === "enabled" && env.BRAIN_RUNTIME_MODE === "sovereign"
    && !env.BRAIN_API_URL?.trim() && !!env.CRON_SECRET?.trim()
    && !!env.BLOB_READ_WRITE_TOKEN?.trim();
}

async function readJournal(path: string): Promise<{value:unknown;etag:string}|null> {
  const result = await get(path,{access:"private",useCache:false});
  if (!result) return null;
  if (result.statusCode !== 200 || !result.stream || !result.blob.etag) throw Error("continuation_read_unavailable");
  const reader = result.stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while(true) {
      const {done,value} = await reader.read();
      if(done) break;
      size += value.byteLength;
      if(size > MAX_JOURNAL_BYTES) { await reader.cancel(); throw Error("continuation_size_limit"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return {value:JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks))),etag:result.blob.etag};
}

async function context() {
  if (!continuationEnabled()) throw Error("continuation_not_enabled");
  const selection = historicalSelection(process.env);
  if (!selection || !historicalCheckpointPath(selection) || !selection.rawSha256) throw Error("continuation_root_unselected");
  const root = await loadHistoricalSnapshot(selection);
  if (!root) throw Error("continuation_root_unverified");
  const rootDigest = selection.rawSha256;
  // No configurable pathname. Distinct from all source/checkpoint objects.
  const path = `sovereign/continuations/v1/${rootDigest}/journal.json`;
  const existing = await readJournal(path);
  const journal = existing ? verifyJournal(existing.value,root,rootDigest) : emptyJournal(root,rootDigest);
  return {root,rootDigest,path,existing,journal};
}

export async function readContinuation(): Promise<ContinuationJournal> {
  return (await context()).journal;
}

export async function executeContinuation(completedAt = new Date().toISOString()) {
  const {root,rootDigest,path,existing,journal} = await context();
  const cycle = nextCycle(root,journal,completedAt);
  if (!cycle) return {status:"idle_or_already_committed",cycles:journal.cycles.length,tick:journal.cycles.at(-1)?.tick ?? root.ticks};
  const updated: ContinuationJournal = {...journal,cycles:[...journal.cycles,cycle]};
  const body = JSON.stringify(updated);
  if (Buffer.byteLength(body) > MAX_JOURNAL_BYTES) throw Error("continuation_size_limit");
  // One conditional commit is the publication point. On collision or uncertain
  // network result, never overwrite unconditionally. A later invocation rereads
  // the authoritative journal and daily idempotency prevents duplicate cycles.
  try {
    await put(path,body,{access:"private",addRandomSuffix:false,contentType:"application/json",
      ...(existing ? {allowOverwrite:true,ifMatch:existing.etag} : {allowOverwrite:false})});
  } catch {
    const observed = await readJournal(path);
    if (!observed) throw Error("continuation_commit_unconfirmed");
    const recovered = verifyJournal(observed.value,root,rootDigest);
    if (recovered.cycles.some(c => c.digest === cycle.digest)) return {status:"committed_reconciled",cycles:recovered.cycles.length,tick:cycle.tick,digest:cycle.digest};
    if (recovered.cycles.at(-1)?.completedAt.slice(0,10) === completedAt.slice(0,10)) return {status:"concurrent_commit_won",cycles:recovered.cycles.length,tick:recovered.cycles.at(-1)?.tick};
    throw Error("continuation_commit_conflict_or_unconfirmed");
  }
  const observed = await readJournal(path);
  if (!observed) throw Error("continuation_readback_unavailable");
  const verified = verifyJournal(observed.value,root,rootDigest);
  if (historicalDigest(verified.cycles.slice(0,updated.cycles.length)) !== historicalDigest(updated.cycles)) throw Error("continuation_readback_mismatch");
  return {status:"committed",cycles:verified.cycles.length,tick:cycle.tick,digest:cycle.digest};
}
