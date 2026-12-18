import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";
const source = fs.readFileSync(new URL("../src/lib/atlas-contract.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
const { projectObservation, validateObservation, observationAge, isAtlasSource, MAX_RECORDS } = await import("data:text/javascript;base64," + Buffer.from(outputText).toString("base64"));
const now = "2026-12-15T20:00:00.000Z";
const row = { id: "belief-1", statement: "Test fixture only", confidence: 0.5, state: "hypothesis", metadata: { secret: "never projected" } };
const received = projectObservation("beliefs", { items: [row], next_cursor: "opaque" }, now);
assert.equal(received.records[0].fields.statement, row.statement);
assert.equal(received.nextCursorPresent, true);
assert.equal("metadata" in received.records[0].fields, false);
assert.deepEqual(validateObservation("beliefs", received), received);
assert.equal(observationAge(received, Date.parse(now) + 30001), "stale receipt");
assert.equal(observationAge(received, Date.parse(now) - 1), "stale receipt");
assert.equal(observationAge(received, Date.parse(now) + 1000), "recent receipt");
assert.equal(projectObservation("beliefs", { items: [] }, now).records.length, 0);
assert.equal(projectObservation("beliefs", { items: Array.from({ length: MAX_RECORDS + 1 }, (_, i) => ({ ...row, id: String(i) })) }, now).truncated, true);
for (const raw of [null, {}, { items: [null] }, { items: [row, row] }, { items: [{ ...row, confidence: 2 }] }, { items: [{ ...row, statement: {} }] }, { items: [{ ...row, created_at: "invalid" }] }, { items: [{ ...row, statement: "x".repeat(4001) }] }]) {
  assert.throws(() => projectObservation("beliefs", raw, now));
}
assert.throws(() => validateObservation("evidence", received));
assert.throws(() => validateObservation("beliefs", { ...received, records: [{ id: "1", fields: { metadata: "forbidden" } }] }));
assert.equal(isAtlasSource("__proto__"), false);
assert.equal(isAtlasSource("constructor"), false);
assert.equal(isAtlasSource("tick"), false);
const route = fs.readFileSync(new URL("../src/app/api/atlas/[source]/route.ts", import.meta.url), "utf8");
assert.match(route, /operator_auth_unconfigured/);
assert.match(route, /read_only_authority_unavailable/);
assert.match(route, /redirect: "error"/);
assert.doesNotMatch(route, /export async function (POST|PUT|PATCH|DELETE)/);
assert.doesNotMatch(route, /import .*sovereign-brain/);
const css = fs.readFileSync(new URL("../src/components/atlas/Atlas.module.css", import.meta.url), "utf8");
assert.doesNotMatch(css, /@keyframes|backdrop-filter|filter:|animation:/);
console.log("Atlas contract and structural regression checks: PASS");

const moduleURL = (code) => "data:text/javascript;base64," + Buffer.from(code).toString("base64");
const compile = (code) => ts.transpileModule(code,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText;
const historicalURL = moduleURL(compile(fs.readFileSync(new URL("../src/lib/historical-memory.ts", import.meta.url),"utf8")));
const authorityCode = compile(fs.readFileSync(new URL("../src/lib/atlas-authority.ts", import.meta.url),"utf8")).replaceAll('"./historical-memory"',JSON.stringify(historicalURL)).replaceAll('"./atlas-contract"',JSON.stringify(moduleURL(outputText)));
const { selectAtlasAuthority, projectAtlasArchive } = await import(moduleURL(authorityCode));
const { historicalDigest } = await import(historicalURL);
const fixture = {version:"test",ticks:7,processed:2,identityDigest:"test-only",phase:"wake",focus:null,goals:[],goalLock:null,lastDelta:"none",lastCycle:null,selfPhase:"test",sleepPressure:0,stress:0,wm:[],beliefs:[row],evidence:[],predictions:[],outcomes:[],signals:[],contradictions:[],curiosity:[],learning:[],edges:[]};
const anchor = {sha256:historicalDigest(fixture),identity:fixture.identityDigest};
const archive = projectAtlasArchive("beliefs",fixture,anchor,now);
assert.equal(archive.origin,"historical-snapshot");
assert.equal(archive.snapshotSha256,anchor.sha256);
assert.deepEqual(validateObservation("beliefs",archive),archive);
assert.throws(()=>projectAtlasArchive("beliefs",{...fixture,ticks:8},anchor,now));
assert.throws(()=>projectAtlasArchive("beliefs",fixture,{...anchor,identity:"different"},now));
assert.throws(()=>projectAtlasArchive("health",fixture,anchor,now));
assert.throws(()=>projectAtlasArchive("approvals",fixture,anchor,now));
assert.throws(()=>validateObservation("beliefs",{...archive,snapshotSha256:"bad"}));
assert.equal(selectAtlasAuthority({},"beliefs").mode,"blocked");
const archiveEnv={ATLAS_AUTHORITY_MODE:"historical-blob",BRAIN_SOVEREIGN_MEMORY_SOURCE:"blob",BRAIN_SOVEREIGN_MEMORY_SHA256:anchor.sha256,ATLAS_EXPECTED_BRAIN_IDENTITY:anchor.identity,BLOB_READ_WRITE_TOKEN:"test-only"};
assert.equal(selectAtlasAuthority(archiveEnv,"beliefs").mode,"archive");
assert.equal(selectAtlasAuthority(archiveEnv,"health").mode,"blocked");
assert.equal(selectAtlasAuthority({...archiveEnv,ATLAS_READ_ONLY_UPSTREAM:"https://example.com"},"beliefs").mode,"blocked");
const upstreamEnv={ATLAS_AUTHORITY_MODE:"upstream",BRAIN_RUNTIME_MODE:"upstream",BRAIN_API_URL:"https://example.com",ATLAS_READ_ONLY_UPSTREAM:"https://example.com",BRAIN_API_ALLOWED_HOSTS:"example.com",ATLAS_CERTIFIED_READ_SOURCES:"beliefs,approvals",ATLAS_READ_ONLY_API_KEY:"read-test",BRAIN_API_KEY:"write-test"};
assert.equal(selectAtlasAuthority(upstreamEnv,"beliefs").mode,"upstream");
assert.equal(selectAtlasAuthority(upstreamEnv,"approvals").mode,"blocked");
assert.equal(selectAtlasAuthority(upstreamEnv,"events").mode,"blocked");
assert.equal(selectAtlasAuthority({...upstreamEnv,ATLAS_READ_ONLY_API_KEY:"write-test"},"beliefs").mode,"blocked");
assert.equal(selectAtlasAuthority({...upstreamEnv,ATLAS_READ_ONLY_UPSTREAM:"https://other.example"},"beliefs").mode,"blocked");
console.log("Atlas archive identity, digest, source selection and no-fallback regressions: PASS");

const { compareObservationWindows, chronologicalRows } = await import(moduleURL(outputText));
for (const bad of [
  { ...row, confidence: "0.5" },
  { ...row, statement: 5 },
  { ...row, state: false },
  { ...row, version: -1 },
  { ...row, created_at: "2026-12-15" },
]) assert.throws(() => projectObservation("beliefs", { items: [bad] }, now));
for (const bad of [
  { ...received, records: [{ id: row.id, fields: { statement: row.statement, confidence: "0.5", state: row.state } }] },
  { ...received, records: [{ id: row.id, fields: { statement: row.statement, confidence: 2, state: row.state } }] },
  { ...received, totalInResponse: 0 },
  { ...received, truncated: true },
  { ...received, records: [] },
]) assert.throws(() => validateObservation("beliefs", bad));
const later = "2026-12-15T20:00:15.000Z";
const previous = projectObservation("beliefs", { items: [row,{...row,id:"disappears"},{...row,id:"unchanged"}] }, now);
const next = projectObservation("beliefs", { items: [{...row,confidence:0.6},{...row,id:"newly-visible"},{...row,id:"unchanged"}] }, later);
assert.deepEqual(compareObservationWindows(previous,next),{status:"compared",newlySeen:1,changed:1,noLongerVisible:1,unchanged:1});
assert.equal(compareObservationWindows(null,next).status,"initial");
assert.equal(compareObservationWindows(next,previous).status,"incompatible");
assert.equal(compareObservationWindows(previous,{...next,origin:"historical-snapshot",snapshotSha256:anchor.sha256}).status,"incompatible");
assert.equal(compareObservationWindows(archive,{...archive,snapshotSha256:"a".repeat(64)}).status,"incompatible");
const events = projectObservation("events",{items:[{id:"early",event_type:"cycle.completed",occurred_at:now},{id:"late",event_type:"cycle.completed",occurred_at:later},{id:"a",event_type:"cycle.completed",occurred_at:later}]},later);
assert.deepEqual(chronologicalRows(events).map(x=>x.id),["a","late","early"]);
assert.deepEqual(events.records.map(x=>x.id),["early","late","a"]);
assert.throws(()=>projectObservation("events",{items:[{id:"unknown-time",event_type:"cycle.completed"}]},now));
assert.throws(()=>validateObservation("events",{...events,records:[{id:"unknown-time",fields:{event_type:"cycle.completed"}},...events.records.slice(1)]}));
console.log("Atlas semantic symmetry, observed-window comparison and event ordering: PASS");

const flightCode=compile(fs.readFileSync(new URL("../src/lib/atlas-flight-recorder.ts",import.meta.url),"utf8"));
const {emptyFlightRecorder,recordFlightWindow,interruptFlightRecorder,observedCorrelation,MAX_RECORDED_EVENTS,MAX_RECORDER_RECEIPTS,MAX_RECORDER_BYTES}=await import(moduleURL(flightCode));
const instant=n=>new Date(Date.parse(now)+n*1000).toISOString();
const ev=(id,n,correlation_id="correlation-fixture")=>({id,event_type:"cycle.completed",occurred_at:instant(n),correlation_id,aggregate_type:"cycle",aggregate_id:"test-cycle"});
const window=(items,n)=>validateObservation("events",projectObservation("events",{items},instant(n)));
const first=window([ev("a",1),ev("b",2)],10);
let recorder=recordFlightWindow(emptyFlightRecorder(),first);
assert.equal(recorder.continuity,"initial");
assert.equal(recorder.events.length,2);
assert.deepEqual(observedCorrelation(recorder,"a").map(x=>x.row.id),["b","a"]);
const second=window([ev("b",2),ev("c",3)],11);
const secondState=recordFlightWindow(recorder,second);
assert.equal(secondState.continuity,"overlap");
assert.equal(secondState.events.length,3);
assert.equal(secondState.receipts.at(-1).overlap,1);
assert.equal(secondState.events.find(x=>x.row.id==="b").firstReceipt,instant(10));
assert.equal(secondState.events.find(x=>x.row.id==="b").lastReceipt,instant(11));
assert.equal(recorder.events.length,2,"immutable prior state");
const corrupted=recordFlightWindow(secondState,window([{...ev("b",2),event_type:"belief.created"}],12));
assert.equal(corrupted.continuity,"conflict");
assert.equal(corrupted.conflicts,1);
assert.equal(corrupted.events,secondState.events);
assert.equal(corrupted.lastReceipt,secondState.lastReceipt);
const interrupted=interruptFlightRecorder(secondState);
assert.equal(interrupted.continuity,"interrupted");
assert.deepEqual(interrupted.previousIds,[]);
const resumed=recordFlightWindow(interrupted,window([ev("c",3),ev("d",4)],13));
assert.equal(resumed.continuity,"unproven-gap");
assert.equal(resumed.segment,1);
assert.deepEqual(observedCorrelation(resumed,"d").map(x=>x.row.id),["d"]);
const empty=recordFlightWindow(resumed,window([],14));
assert.equal(empty.continuity,"empty-window");
assert.equal(empty.events.length,4);
const archived={...window([ev("archived",1)],15),origin:"historical-snapshot",snapshotSha256:anchor.sha256};
const switched=recordFlightWindow(empty,archived);
assert.equal(switched.continuity,"context-reset");
assert.deepEqual(switched.events.map(x=>x.row.id),["archived"]);
const backward=recordFlightWindow(switched,window([ev("old",1)],12));
assert.equal(backward.continuity,"conflict");
assert.equal(backward.context,switched.context);
assert.equal(backward.events,switched.events);
assert.equal(recordFlightWindow(switched,received),switched);
let bounded=emptyFlightRecorder();
for(let i=0;i<40;i++) {
  const batch=Array.from({length:10},(_,j)=>ev("event-"+(i*10+j),i*10+j));
  bounded=recordFlightWindow(bounded,window(batch,1000+i));
}
assert.equal(bounded.events.length,MAX_RECORDED_EVENTS);
assert.equal(bounded.receipts.length,MAX_RECORDER_RECEIPTS);
assert.equal(bounded.discarded,400-MAX_RECORDED_EVENTS);
assert.equal(bounded.events[0].row.id,"event-399");
let byteBounded=emptyFlightRecorder();
for(let i=0;i<6;i++){
  const batch=Array.from({length:50},(_,j)=>({...ev("wide-"+(i*50+j),i*50+j),aggregate_id:"é".repeat(4000),aggregate_type:"x".repeat(4000)}));
  byteBounded=recordFlightWindow(byteBounded,window(batch,2000+i));
}
assert(Buffer.byteLength(JSON.stringify(byteBounded.events),"utf8")<=MAX_RECORDER_BYTES);
assert(byteBounded.events.length<MAX_RECORDED_EVENTS);
assert(byteBounded.discarded>0);
console.log("Atlas flight recorder: continuity, identity conflicts, authority isolation, receipt ordering, immutable state and bounded retention PASS");
