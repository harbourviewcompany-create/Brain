/** Separate private continuation journal; never writes to the historical root. */
import { get, put } from "@vercel/blob";
import { historicalCheckpointPath, historicalSelection, historicalDigest } from "./historical-memory";
import { loadHistoricalSnapshot } from "./sovereign-persist";
import { emptyJournal, nextCycle, verifyJournal, MAX_JOURNAL_BYTES, type ContinuationJournal } from "./cognitive-continuation";
import { emptyCommands, verifyCommands } from "./operator-cognition";
import { archiveRef, COMMAND_PAGE_SIZE, findRequest, initialSegment, lastSequence, needsEarlierPage, nextSegmentCommand, parseRequest, rollSegment, verifySegment, type ArchiveRef, type CommandSegment, type RequestInput } from "./operator-segments";

export function continuationEnabled(env: Record<string,string|undefined> = process.env): boolean {
  return env.BRAIN_CONTINUATION_MODE === "enabled" && env.BRAIN_RUNTIME_MODE === "sovereign"
    && !env.BRAIN_API_URL?.trim() && !!env.CRON_SECRET?.trim()
    && !!env.BLOB_READ_WRITE_TOKEN?.trim();
}

export async function readJournal(path: string): Promise<{value:unknown;etag:string}|null> {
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

export async function rootContext() {
  if (!continuationEnabled()) throw Error("continuation_not_enabled");
  const selection = historicalSelection(process.env);
  if (!selection || !historicalCheckpointPath(selection) || !selection.rawSha256) throw Error("continuation_root_unselected");
  const root = await loadHistoricalSnapshot(selection);
  if (!root) throw Error("continuation_root_unverified");
  const rootDigest = selection.rawSha256;
  return {root,rootDigest};
}

async function context() {
  const {root,rootDigest}=await rootContext();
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

/** The v1 command object is immutable input to v2, never overwritten. */
async function commandContext() {
  const {root,rootDigest}=await rootContext();
  const prefix=`sovereign/continuations/v1/${rootDigest}`;
  const old=await readJournal(prefix+"/operator-commands.json");
  const legacy=old?verifyCommands(old.value,root,rootDigest):emptyCommands(rootDigest);
  const path=prefix+"/operator-v2/head.json";
  const existing=await readJournal(path);
  const segment=existing?verifySegment(existing.value,root,legacy):initialSegment(rootDigest,legacy);
  return {root,rootDigest,legacy,path,prefix,existing,segment};
}
type CommandContext=Awaited<ReturnType<typeof commandContext>>;
const archivePath=(c:CommandContext,digest:string)=>c.prefix+"/operator-v2/archive/"+digest+".json";
async function readArchive(c:CommandContext,ref:ArchiveRef):Promise<CommandSegment> {
  const raw=await readJournal(archivePath(c,ref.digest));
  if(!raw) throw Error("command_archive_missing");
  return verifySegment(raw.value,c.root,c.legacy,ref);
}
async function persistArchive(c:CommandContext,page:CommandSegment) {
  const ref=archiveRef(page);
  const path=archivePath(c,ref.digest);
  const body=JSON.stringify(page);
  if(Buffer.byteLength(body)>MAX_JOURNAL_BYTES) throw Error("command_page_size");
  try { await put(path,body,{access:"private",addRandomSuffix:false,allowOverwrite:false,contentType:"application/json"}); }
  catch { /* Concurrent archival is safe only if exact readback verifies. */ }
  await readArchive(c,ref);
  return ref;
}
/** Bound work per invocation; an unverified retry is rejected rather than
 * appended twice. This is not a lifetime limit. */
async function findCommitted(c:CommandContext,input:RequestInput) {
  let page=c.segment;
  for(let i=0;i<32;i++) {
    const match=findRequest(page,input);
    if(match) return match;
    if(!needsEarlierPage(page,input)) return undefined;
    page=await readArchive(c,page.previous!);
  }
  throw Error("command_retry_history_unconfirmed");
}
export async function readOperatorCommands() {
  const c=await commandContext();
  // Current page is replayed; verify the immediate archive link before reporting
  // it. Full older history is accessible through the explicit archive endpoint.
  if(c.segment.previous) await readArchive(c,c.segment.previous);
  return {events:c.segment.previous?c.segment.events:[...c.legacy.events,...c.segment.events],
    total:lastSequence(c.segment),previousArchive:c.segment.previous?.digest??null};
}
export async function readOperatorArchive(digest:string) {
  if(!/^[a-f0-9]{64}$/.test(digest)) throw Error("invalid_archive_digest");
  const c=await commandContext();
  const raw=await readJournal(archivePath(c,digest));
  if(!raw) throw Error("command_archive_missing");
  const page=verifySegment(raw.value,c.root,c.legacy);
  if(archiveRef(page).digest!==digest) throw Error("archive_digest_mismatch");
  if(page.previous) await readArchive(c,page.previous);
  return {events:page.previous?page.events:[...c.legacy.events,...page.events],previousArchive:page.previous?.digest??null};
}
export async function executeOperatorCommand(body:unknown) {
  const input=parseRequest(body);
  const c=await commandContext();
  const prior=await findCommitted(c,input);
  if(prior) return prior;
  let segment=c.segment;
  if(segment.events.length===COMMAND_PAGE_SIZE) {
    await persistArchive(c,segment);
    segment=rollSegment(segment);
  }
  const event=nextSegmentCommand(c.root,segment,input,new Date().toISOString());
  const updated:CommandSegment={...segment,events:[...segment.events,event]};
  const encoded=JSON.stringify(updated);
  if(Buffer.byteLength(encoded)>MAX_JOURNAL_BYTES) throw Error("command_page_size");
  try {
    await put(c.path,encoded,{access:"private",addRandomSuffix:false,contentType:"application/json",
      ...(c.existing?{allowOverwrite:true,ifMatch:c.existing.etag}:{allowOverwrite:false})});
  } catch {
    const observed=await commandContext();
    const found=await findCommitted(observed,input);
    if(found) return found;
    throw Error("command_commit_conflict_retry");
  }
  const observed=await commandContext();
  const found=await findCommitted(observed,input);
  if(!found||found.digest!==event.digest) throw Error("command_readback_mismatch");
  return found;
}

/** Read the next contiguous page from the verified command authority.
 * Never jump a missing archive or silently skip unexamined commands. */
export async function readOperatorCommandBatch(after:number,limit=16):Promise<import("./operator-cognition").CommandEvent[]> {
  if(!Number.isSafeInteger(after)||after<0||!Number.isSafeInteger(limit)||limit<1||limit>16)throw Error("command_cursor_invalid");
  const c=await commandContext();
  const total=lastSequence(c.segment);
  if(after>total)throw Error("command_cursor_ahead");
  if(after===total)return [];
  if(after<c.legacy.events.length)return c.legacy.events.slice(after,after+limit);
  const next=after+1;
  let page=c.segment;
  for(let i=0;i<32;i++){
    const index=page.events.findIndex(e=>e.sequence===next);
    if(index>=0)return page.events.slice(index,index+limit);
    if(!page.previous||next>page.previous.lastSequence)throw Error("command_cursor_gap");
    page=await readArchive(c,page.previous);
  }
  throw Error("command_cursor_archive_budget");
}
