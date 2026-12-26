/**
 * Deterministic regression tests for Observatory relationship integrity.
 * Executes the actual production integrity implementation.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];

function assert(condition, message) {
  if (!condition) failures.push(message);
}

// Transpile the actual production module, not a duplicate implementation.
const { default: ts } = await import("typescript");
const source = fs.readFileSync(path.join(root, "src/lib/integrity.ts"), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText;
const {
  normalizeIdArray, normalizeContradictionRecord, normalizeContradictionList,
  normalizeOpportunityList, readListEnvelope, observationFreshness, canonicalObservation,
  reconcileRelationshipRecords, runPollWithDeadline, observationSignature,
  OBSERVATION_SOURCES, sourceObservation, validateSourcePayload, boundedSourceRead, unsafeProjectionIssues,
} = await import("data:text/javascript;base64," + Buffer.from(compiled).toString("base64"));

{
  const r = normalizeIdArray(undefined, "t.belief_ids");
  assert(r.value.length === 0, "missing -> empty array");
  assert(r.issues.some((i) => i.kind === "missing"), "missing kind");
}
{
  const r = normalizeIdArray(null, "t.belief_ids");
  assert(r.issues.some((i) => i.kind === "missing"), "null treated as missing");
}
{
  const r = normalizeIdArray("not-array", "t.belief_ids");
  assert(r.value.length === 0, "malformed -> empty");
  assert(r.issues.some((i) => i.kind === "malformed"), "malformed kind");
}
{
  const r = normalizeIdArray([], "t.belief_ids");
  assert(r.value.length === 0, "empty stays empty");
  assert(r.issues.some((i) => i.kind === "empty"), "empty kind for present empty array");
}
{
  const r = normalizeIdArray(["a", 2, "", "b", null], "t.belief_ids");
  assert(JSON.stringify(r.value) === JSON.stringify(["a", "b"]), "preserve valid string ids only");
  assert(r.issues.some((i) => i.kind === "rejected_element" && i.rejectedCount === 3), "reject non-strings");
  assert(r.issues.some((i) => i.preservedCount === 2), "preserved count");
}
{
  const r = normalizeContradictionRecord({
    id: "c1",
    belief_ids: undefined,
    supporting_evidence_ids: ["e1", 9],
    contradicting_evidence_ids: "bad",
  });
  assert(Array.isArray(r.value.belief_ids), "belief_ids always array");
  assert(r.value.supporting_evidence_ids[0] === "e1", "keep valid supporting id");
  assert(r.value.contradicting_evidence_ids.length === 0, "malformed contradicting -> []");
  assert(r.issues.length >= 2, "issues recorded for missing and malformed");
}
{
  const r = normalizeContradictionList(undefined);
  assert(r.value.length === 0 && r.issues[0].kind === "missing", "list missing");
}
{
  const r = normalizeContradictionList({ not: "array" });
  assert(r.value.length === 0 && r.issues[0].kind === "malformed", "list malformed");
}
{
  const r = normalizeContradictionList([
    { id: "ok", belief_ids: ["b1"], supporting_evidence_ids: [], contradicting_evidence_ids: [] },
    null,
    { id: "bad", belief_ids: [1, "b2"] },
  ]);
  assert(r.value.length === 2, "skip non-object records, keep objects");
  assert(r.value[0].belief_ids[0] === "b1", "valid belief preserved");
  assert(r.value[1].belief_ids[0] === "b2", "mixed array preserves strings");
  assert(r.issues.some((i) => i.path === "contradictions[1]"), "index path for bad record");
}

{
  const r = normalizeContradictionList([{ id: "legacy", left: "b1", right: "b2" }, [], {}]);
  assert(JSON.stringify(r.value[0].belief_ids) === '["b1","b2"]', "legacy sovereign belief links preserved");
  assert(r.value.length === 1 && r.issues.some((i) => i.kind === "missing"), "invalid records rejected and legacy gap reported");
}
{
  const r = normalizeOpportunityList([{ id: "o1", belief_ids: ["b1", null] }, null]);
  assert(r.value.length === 1 && r.value[0].belief_ids[0] === "b1" && r.issues.length === 2, "opportunity normalization");
}
{
  assert(readListEnvelope({}, "x").issues[0].kind === "missing", "missing envelope items diagnosed");
  assert(readListEnvelope({ items: {} }, "x").issues[0].kind === "malformed", "invalid envelope items diagnosed");
  assert(readListEnvelope({ items: [] }, "x").issues.length === 0, "explicit empty collection valid");
}
{
  const prior = "2026-01-01T00:00:00Z", current = "2026-01-01T00:01:00Z";
  assert(observationFreshness(current, prior, ["read failed"], []).verifiedAt === prior, "failed read cannot advance verifiedAt");
  assert(observationFreshness(current, null, [], [{path:"x",kind:"missing",detail:"missing"}]).verifiedAt === null, "first degraded read not verified");
  assert(observationFreshness(current, prior, [], []).verifiedAt === current, "valid read advances verifiedAt");
}
{
  assert(canonicalObservation({b:1,a:2}) === canonicalObservation({a:2,b:1}), "canonical object order");
  assert(canonicalObservation(["a,b"]) !== canonicalObservation(["a","b"]), "delimiter collision prevented");
  assert(canonicalObservation({source:"a",target:"b",weight:1}) !== canonicalObservation({source:"a",target:"b",weight:2}), "edge change preserved");
  const stale = {capturedAt:"t1",verifiedAt:"t0",stale:true,errors:["timeout"],signature:"previous"};
  assert(observationSignature(stale) === observationSignature({...stale,signature:observationSignature(stale),capturedAt:"t2"}), "repeated stale samples never recursively embed previous signatures");
}

{
  const old = [{ id: "old", belief_ids: ["prior"], supporting_evidence_ids: ["evidence"], contradicting_evidence_ids: [] }];
  const normalized = normalizeContradictionList([
    { id: "old", belief_ids: [], contradicting_evidence_ids: [] },
    { id: "new", belief_ids: ["new-belief"], supporting_evidence_ids: [], contradicting_evidence_ids: [] },
  ]);
  const result = reconcileRelationshipRecords(normalized, old, "contradiction", ["belief_ids","supporting_evidence_ids","contradicting_evidence_ids"]);
  assert(result.length === 2 && result[1].belief_ids[0] === "new-belief", "legacy record cannot freeze new observations");
  assert(result[0].belief_ids.length === 0 && result[0].supporting_evidence_ids[0] === "evidence", "explicit empty wins; missing field retains prior observed link");
}
{
  const controller = new AbortController();
  assert(await runPollWithDeadline(Promise.resolve("ok"), controller, 1000) === "ok" && !controller.signal.aborted, "successful poll clears deadline");
  const hung = new AbortController();
  let timeout = false;
  try { await runPollWithDeadline(new Promise(() => {}), hung, 5); } catch (error) { timeout = error.message === "poll deadline exceeded"; }
  assert(timeout && hung.signal.aborted, "hung poll is bounded and aborts");
  const cancelled = new AbortController();
  const pending = runPollWithDeadline(new Promise(() => {}), cancelled, 1000);
  cancelled.abort();
  let aborted = false;
  try { await pending; } catch (error) { aborted = error.name === "AbortError"; }
  assert(aborted, "unmount cancellation settles even an uncooperative transport");
}
async function loadProduction(relativePath, rewrite = (source) => source) {
  const source = fs.readFileSync(path.join(root, relativePath), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  return import("data:text/javascript;base64," + Buffer.from(rewrite(compiled)).toString("base64"));
}
{
  // Exercise the real sovereign writer with an isolated, deterministic store fixture.
  const fixtureModule = `
    const nowValue = "2026-01-01T00:00:00Z";
    const belief = (id, statement) => ({id, statement, confidence: 0.8, state: "established", created_at: nowValue, updated_at: nowValue, version: 1, evidence_ids: [], contradiction_ids: []});
    export const fixture = { goals: [], beliefs: new Map([["a",belief("a","Continuity without storage")],["b",belief("b","Continuity requires durable storage")]]), contradictions: [], predictions: new Map(), outcomes: [], curiosity: [], phase: "wake", ticks: 1, sleepPressure: 0.1 };
    export const store = () => fixture;
    export const now = () => nowValue;
    export const clamp = (n) => Math.max(0, Math.min(1,n));
  `;
  const url = "data:text/javascript;base64," + Buffer.from(fixtureModule).toString("base64");
  const {fixture} = await import(url);
  const {evolveAfterTick} = await loadProduction("src/lib/sovereign-evolve.ts", (source) => source.replace('"./sovereign-engine"', JSON.stringify(url)));
  evolveAfterTick();
  const written = fixture.contradictions[0];
  assert(JSON.stringify(written?.belief_ids) === '["a","b"]' && written?.status === "open", "real sovereign writer emits canonical belief links");
  assert(written?.supporting_evidence_ids.length === 0 && written?.contradicting_evidence_ids.length === 0, "writer does not invent evidence attribution");
  const normalized = normalizeContradictionList([{id:"legacy",left:"a",right:"b"}, ...fixture.contradictions]);
  const snapshot = {
    capturedAt:"2026-01-01T00:00:00Z", verifiedAt:null, stale:true, signature:"fixture",
    health:null, runner:null, signals:[], evidence:[], workingMemory:null, beliefs:[...fixture.beliefs.values()],
    predictions:[], edges:[], contradictions:normalized.value, curiosity:[], sources:[], approvals:[], opportunities:[],
    outcomes:[{id:"out-1",prediction_id:"p1",result:"confirmed",occurred_at:"2026-01-01T00:00:00Z"}],
    learningEvents:[], organism:null, selfState:null, organismCuriosity:[], agencyActions:[], quarantine:[], persistence:null,
    integrityIssues:normalized.issues, errors:["legacy relationships incomplete"]
  };
  const {buildCognitiveScene} = await loadProduction("src/lib/observatory.ts");
  const {buildLivingBrainModel} = await loadProduction("src/lib/living-brain.ts");
  const scene = buildCognitiveScene(snapshot);
  const model = buildLivingBrainModel(snapshot, scene);
  assert(scene.nodes.some((node) => node.objectId === "legacy") && scene.nodes.some((node) => node.objectId === written.id), "real scene renders legacy and canonical contradictions");
  assert(scene.nodes.some((node) => node.objectId === "out-1" && node.label.includes("not reported")), "unreported outcome metrics are not fabricated");
  assert(model.outcomes[0]?.id === "out-1" && model.state === "degraded", "real living model handles legacy outcomes");
  assert(model.warnings.some((warning) => warning.label === "OUTCOME ATTRIBUTION INCOMPLETE"), "outcome completeness warning");
}

{
  assert(Object.keys(OBSERVATION_SOURCES).length === 21, "all 21 source contracts registered");
  const t1 = "2026-01-01T00:00:00Z", t2 = "2026-01-01T00:01:00Z";
  const empty = sourceObservation("contradictions", undefined, t1, t1, {items:[]}, [], false);
  assert(empty.status === "empty" && empty.lastValidatedAt === t1, "explicit empty independently validated");
  const malformed = sourceObservation("contradictions", empty, t2, t2, {items:{}}, validateSourcePayload("contradictions", {items:{}}), true);
  assert(malformed.status === "stale" && malformed.lastValidatedAt === t1 && malformed.lastReceivedAt === t2, "invalid response retains validation clock");
  const missing = sourceObservation("health", undefined, t2, null, undefined, ["timeout"], false);
  assert(missing.status === "unavailable" && missing.lastValidatedAt === null, "never-observed source unavailable");
  assert(validateSourcePayload("contradictions", {items:[{id:"x",left:"a",right:"b"}]}).length > 0, "legacy identifiers not silently certified");
  assert(validateSourcePayload("beliefs", {items:[{id:"a",statement:"x",confidence:0.5,state:"hypothesis"}]}).length === 0, "valid belief shape");
  assert(validateSourcePayload("beliefs", {items:[{id:"a",statement:[],confidence:"0.5",state:"hypothesis"}]}).length > 0, "malformed belief fields detected");
  const recovered = sourceObservation("contradictions", malformed, t2, t2, {items:[]}, [], false);
  assert(recovered.lastValidatedAt === t2 && recovered.status === "empty", "recovery advances only its own clock");
  assert(observationSignature({sourceObservations:{contradictions:empty}}) === observationSignature({sourceObservations:{contradictions:{...empty,receivedAt:t2,lastValidatedAt:t2}}}), "freshness clocks do not churn semantic history");
  assert(observationSignature({sourceObservations:{contradictions:empty}}) !== observationSignature({sourceObservations:{contradictions:malformed}}), "freshness transitions affect history");
  const controller = new AbortController();
  let arrivals = 0;
  const fast = boundedSourceRead(Promise.resolve("healthy"), controller.signal, () => arrivals++);
  const slow = boundedSourceRead(new Promise(() => {}), controller.signal, () => arrivals++);
  const joined = Promise.allSettled([fast, slow]);
  await fast;
  controller.abort(new Error("deadline"));
  const result = await joined;
  assert(result[0].status === "fulfilled" && result[1].status === "rejected" && arrivals === 1, "deadline preserves completed independent reads");
}

{
  const objects = {
    health: {status:"ok",version:"1",persistence:"in-process"},
    runner: {ticks:1,total_processed:0},
    workingMemory: {size:0,capacity:9,observed_at:null},
    organism: {self_state:{}}, selfState: {current_focus_summary:null},
    persistence: {store:"isolated",reachable:true}
  };
  const bare = new Set(["organismCuriosity","agencyActions","quarantine"]);
  const time = "2026-01-01T00:00:00Z";
  for (const source of Object.keys(OBSERVATION_SOURCES)) {
    const valid = objects[source] ?? (bare.has(source) ? [] : {items:[]});
    const issues = validateSourcePayload(source, valid);
    assert(issues.length === 0, `${source}: valid contract accepted`);
    assert(unsafeProjectionIssues(source, valid).length === 0, `${source}: valid projection`);
    const verified = sourceObservation(source, undefined, time, time, valid, issues, false);
    assert(verified.lastValidatedAt === time && verified.displayedAt === time, `${source}: validation and projection independently recorded`);
    const invalid = validateSourcePayload(source, null);
    assert(invalid.length > 0, `${source}: missing payload rejected`);
    const degraded = sourceObservation(source, verified, time, null, undefined, invalid, true, [], false);
    assert(degraded.status === "stale" && degraded.lastValidatedAt === time && degraded.displayedAt === time, `${source}: stale retained evidence`);
  }
  assert(unsafeProjectionIssues("beliefs", {items:[{id:"x",statement:{bad:true}}]}).length > 0, "object cannot be rendered as a belief label");
  assert(unsafeProjectionIssues("health", {status:{bad:true}}).length > 0, "unsafe health label rejected");
  assert(unsafeProjectionIssues("runner", {ticks:{bad:true}}).length > 0, "unsafe runner metric rejected");
  assert(unsafeProjectionIssues("contradictions", {items:[{id:"x",left:"a",right:"b"}]}).length === 0, "legacy contradiction is render-safe but unverified");
  const retained = [];
  const normal = normalizeContradictionList([{id:"x",belief_ids:["b"],contradicting_evidence_ids:[]}]);
  reconcileRelationshipRecords(normal,[{id:"x",belief_ids:["a"],supporting_evidence_ids:["e"],contradicting_evidence_ids:[]}],"contradiction",["supporting_evidence_ids"],p=>retained.push(p));
  assert(retained[0] === "contradiction:x.supporting_evidence_ids", "mixed observations identify retained fields");
}

{
  // Real authority selector; replace I/O adapters, never duplicate selection logic.
  const {resolveRuntimeAuthority} = await loadProduction("src/lib/brain-upstream.ts", source =>
    source.replace('import { getVercelOidcToken } from "@vercel/oidc";', 'const getVercelOidcToken = async () => "";')
      .replace('import { handleSovereign } from "@/lib/sovereign-brain";', 'const handleSovereign = async () => { throw new Error("unexpected fallback"); };'));
  const valid = {BRAIN_API_URL:"https://brain.example.com/api",BRAIN_API_ALLOWED_HOSTS:"brain.example.com",VERCEL:"1"};
  assert(resolveRuntimeAuthority(valid).mode === "upstream", "approved exact upstream");
  for (const env of [
    {...valid,BRAIN_API_ALLOWED_HOSTS:""},
    {...valid,BRAIN_API_ALLOWED_HOSTS:"example.com"},
    {...valid,BRAIN_API_URL:"https://evil.example.com/api"},
    {...valid,BRAIN_API_URL:"http://brain.example.com/api"},
    {...valid,BRAIN_API_URL:"https://user:secret@brain.example.com/api"},
    {...valid,BRAIN_API_URL:"https://brain.example.com:8080/api"},
    {...valid,BRAIN_API_URL:"https://brain.example.com/api?bad=1"},
    {...valid,BRAIN_API_URL:"https://brain.example.com/api#bad"},
    {...valid,BRAIN_RUNTIME_MODE:"sovereign"},
    {...valid,BRAIN_API_URL:""},
    {VERCEL:"1",OBSERVATORY_ISOLATED_TEST:"1"},
    {NODE_ENV:"production"},
  ]) assert(resolveRuntimeAuthority(env).mode === "blocked", "invalid or ambiguous source must never fall through to sovereign");
  assert(resolveRuntimeAuthority({VERCEL:"1",BRAIN_RUNTIME_MODE:"sovereign"}).mode === "sovereign", "explicit sovereign selection");
  assert(resolveRuntimeAuthority({NODE_ENV:"production",OBSERVATORY_ISOLATED_TEST:"1"}).mode === "sovereign", "isolated CI selection");
}

{
  const { historicalSelection, isolatedKernelAllowed, historicalDigest, verifiedHistoricalPayload, historicalHydrator, historicalCheckpointPath, verifyCheckpointBytes } = await loadProduction("src/lib/historical-memory.ts");
  const fixture = { version:"v",ticks:0,processed:0,identityDigest:"original",phase:"wake",focus:null,goals:[],goalLock:null,lastDelta:"original",lastCycle:null,selfPhase:"observing",sleepPressure:0,stress:0,wm:[],beliefs:[{id:"historic",statement:"original",confidence:0.5,state:"established"}],evidence:[],predictions:[],outcomes:[],signals:[],contradictions:[],curiosity:[],learning:[],edges:[] };
  const hash = historicalDigest(fixture);
  const selection = historicalSelection({BRAIN_SOVEREIGN_MEMORY_SOURCE:"blob",BRAIN_SOVEREIGN_MEMORY_SHA256:hash});
  assert(selection?.source === "blob", "historical source explicitly selected");
  assert(verifiedHistoricalPayload(fixture,selection) === fixture, "exact historical payload accepted");
  assert(verifiedHistoricalPayload({...fixture,focus:"altered"},selection) === null, "altered snapshot blocked");
  assert(verifiedHistoricalPayload({...fixture,beliefs:[...fixture.beliefs,...fixture.beliefs]},selection) === null, "duplicate records blocked");
  assert(historicalSelection({BRAIN_SOVEREIGN_MEMORY_SOURCE:"blob"}) === null, "unanchored historical memory blocked");
  const bytes = new TextEncoder().encode(JSON.stringify(fixture));
  const { createHash } = await import("node:crypto");
  const rawSha256 = createHash("sha256").update(bytes).digest("hex");
  const checkpoint = historicalSelection({ BRAIN_SOVEREIGN_MEMORY_SOURCE:"blob", BRAIN_SOVEREIGN_MEMORY_SHA256:hash, BRAIN_SOVEREIGN_MEMORY_RAW_SHA256:rawSha256 });
  assert(historicalCheckpointPath(checkpoint) === "sovereign/recovery-checkpoints/sha256-"+rawSha256+".json", "checkpoint path derived from digest only");
  assert(verifyCheckpointBytes(bytes,checkpoint)?.identityDigest === fixture.identityDigest, "exact checkpoint bytes restore identity");
  assert(verifyCheckpointBytes(new TextEncoder().encode(JSON.stringify(fixture,null,2)),checkpoint) === null, "byte-level mutation rejected even if canonical content unchanged");
  assert(verifyCheckpointBytes(bytes,{...checkpoint,sha256:"0".repeat(64)}) === null, "canonical digest mismatch rejected");
  assert(historicalCheckpointPath(selection) === null, "legacy live object is not a checkpoint");
  assert(historicalSelection({BRAIN_SOVEREIGN_MEMORY_SOURCE:"blob",BRAIN_SOVEREIGN_MEMORY_SHA256:hash,BRAIN_SOVEREIGN_MEMORY_RAW_SHA256:"../../live"})===null, "untrusted path rejected");

  assert(!isolatedKernelAllowed({VERCEL:"1",OBSERVATORY_ISOLATED_TEST:"1"}), "hosted seed exception forbidden");
  assert(!isolatedKernelAllowed({NODE_ENV:"production",OBSERVATORY_ISOLATED_TEST:"1",DATABASE_URL:"configured"}), "test kernel cannot touch remote persistence");
  assert(isolatedKernelAllowed({NODE_ENV:"production",OBSERVATORY_ISOLATED_TEST:"1"}), "isolated CI remains available");
  let loads=0,applies=0,resolve;
  const pending = new Promise(r=>resolve=r);
  const hydrate = historicalHydrator(()=>{loads++;return pending;},()=>{applies++;});
  const a=hydrate(),b=hydrate();
  resolve(fixture);
  assert((await a) && (await b) && loads===1 && applies===1, "single-flight restoration publishes once");
  let attempts=0;
  const retry = historicalHydrator(async()=> ++attempts===1 ? null : fixture,()=>{});
  assert(!(await retry()) && await retry() && attempts===2, "failed recovery remains retryable without seeding");
}

{
  const {readMotionPreference,writeMotionPreference}=await loadProduction("src/lib/motion-preference.ts");
  const denied=()=>{throw new DOMException("storage denied","SecurityError");};
  assert(readMotionPreference(denied)===null,"denied storage getter does not crash initial render");
  assert(readMotionPreference(()=>({getItem(){throw new DOMException("denied","SecurityError");}}))===null,"denied preference read is optional");
  assert(!writeMotionPreference(denied,"off"),"denied storage getter does not crash interaction");
  assert(!writeMotionPreference(()=>({setItem(){throw new DOMException("quota","QuotaExceededError");}}),"off"),"quota error does not crash interaction");
  assert(readMotionPreference(()=>({getItem:()=>"bogus"}))===null,"invalid preference ignored");
  assert(readMotionPreference(()=>({getItem:()=>"reduced"}))==="reduced","valid saved preference retained");
  let saved="";
  assert(writeMotionPreference(()=>({setItem:(_key,value)=>{saved=value;}}),"off")&&saved==="off","preference can be saved normally");
}

{
  const histSrc = fs.readFileSync(path.join(root,"src/lib/historical-memory.ts"),"utf8");
  const histJs = ts.transpileModule(histSrc,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
  const histUrl = "data:text/javascript;base64,"+Buffer.from(histJs).toString("base64");
  const { historicalDigest } = await import(histUrl);
  const { emptyJournal, nextCycle, verifyJournal, planInvestigation } = await loadProduction("src/lib/cognitive-continuation.ts",c=>c.replace('from "./historical-memory"','from '+JSON.stringify(histUrl)));
  const rootState = {version:"fixture",ticks:48,processed:48,identityDigest:"original",phase:"wake",focus:null,goals:[],goalLock:null,lastDelta:"original",lastCycle:null,selfPhase:"observing",sleepPressure:0,stress:0,wm:[],beliefs:[{id:"b1",statement:"test hypothesis",confidence:0.5,state:"hypothesis",evidence_ids:["missing","e1"]}],evidence:[{id:"e1"}],predictions:[{id:"p1",belief_id:"b1",status:"open"}],outcomes:[],signals:[],contradictions:[],curiosity:[],learning:[],edges:[]};
  const digest=historicalDigest(rootState);
  const before=JSON.stringify(rootState);
  const journal=emptyJournal(rootState,digest);
  const cycle=nextCycle(rootState,journal,"2026-01-01T00:00:00.000Z");
  assert(cycle?.tick===49 && cycle.plan.predictionId==="p1","continuation starts after actual base tick and selects unresolved prediction");
  assert(cycle?.plan.externalVerification==="not_established" && cycle.plan.missingEvidenceIds[0]==="missing","unverified evidence remains unverified");
  journal.cycles.push(cycle);
  assert(nextCycle(rootState,journal,"2026-01-01T10:00:00.000Z")===null,"same-day retry is idempotent");
  assert(verifyJournal(journal,rootState,digest).cycles.length===1,"journal replay verifies");
  let rejected=false;
  try { verifyJournal({...journal,cycles:[{...cycle,tick:99}]},rootState,digest); } catch { rejected=true; }
  assert(rejected,"mutated continuation event rejected");
  rejected=false;
  try { verifyJournal(journal,rootState,"0".repeat(64)); } catch { rejected=true; }
  assert(rejected,"wrong root rejected");
  assert(planInvestigation(rootState,journal.cycles).kind==="await_observation","idle operation cannot fabricate new work");
  assert(nextCycle(rootState,journal,"2026-01-02T00:00:00.000Z")===null,"idle day cannot inflate completed cycle count");
  assert(JSON.stringify(rootState)===before,"historical root is never mutated");
  {
  // V2 preserves the exact legacy journal and distinguishes investigation kinds.
  const legacySrc=fs.readFileSync(path.join(root,"src/lib/cognitive-continuation.ts"),"utf8");
  const legacyJs=ts.transpileModule(legacySrc,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText.replace('from "./historical-memory"','from '+JSON.stringify(histUrl));
  const legacyUrl="data:text/javascript;base64,"+Buffer.from(legacyJs).toString("base64");
  const {emptyInvestigationJournal,replayInvestigationJournal,appendInvestigationAction}=await loadProduction("src/lib/investigation-lifecycle.ts",c=>c.replace('from "./historical-memory"','from '+JSON.stringify(histUrl)).replace('from "./cognitive-continuation"','from '+JSON.stringify(legacyUrl)));
  const oldJournal=JSON.stringify(journal);
  const authority=new Map();
  const verify=(action,task)=>authority.get(action.receiptDigest)===JSON.stringify([action.kind,task.investigationId]);
  const replay=v=>replayInvestigationJournal(v,rootState,digest,journal,verify);
  let v2=emptyInvestigationJournal(rootState,digest,journal);
  const state=replay(v2);
  const evidenceTask=state.tasks.find(t=>t.kind==="evidence_review");
  const predictionTask=state.tasks.find(t=>t.kind==="prediction_review");
  assert(evidenceTask?.status==="queued"&&predictionTask?.status==="awaiting_evidence","v2 separates evidence and prediction investigations");
  assert(evidenceTask.id!==predictionTask.id&&predictionTask.legacyDigest===cycle.digest&&evidenceTask.legacyDigest===null,"v2 distinct identities preserve legacy receipt");
  const action=(kind,n,receiptDigest=null,taskId=evidenceTask.id,at="2026-01-02T00:00:00.000Z")=>({taskId,kind,at,requestDigest:historicalDigest({request:n}),receiptDigest});
  const append=(a)=>appendInvestigationAction(v2,rootState,digest,journal,a,verify);
  const refused=(a,reason)=>{try{append(a);return false;}catch(e){return e.message===reason;}};
  assert(refused(action("record_review",1,"1".repeat(64)),"investigation_transition_invalid"),"cannot record review before opening");
  v2=append(action("open",2));
  assert(replay(v2).tasks.find(t=>t.id===evidenceTask.id).status==="awaiting_evidence","opening does not certify knowledge");
  assert(refused(action("open",2),"investigation_request_reused"),"duplicate request rejected");
  assert(refused(action("record_review",3,"1".repeat(64)),"investigation_receipt_unverified_or_reused"),"unverified review rejected");
  const review="2".repeat(64),reopen="3".repeat(64);
  authority.set(review,JSON.stringify(["record_review",evidenceTask.investigationId]));
  v2=append(action("record_review",4,review));
  assert(replay(v2).tasks.find(t=>t.id===evidenceTask.id).status==="review_recorded","authorized review receipt recorded without changing belief");
  assert(refused(action("reopen",5,review),"investigation_receipt_unverified_or_reused"),"receipt replay rejected");
  authority.set(reopen,JSON.stringify(["reopen",evidenceTask.investigationId]));
  v2=append(action("reopen",6,reopen));
  const renewed=replay(v2).tasks.find(t=>t.id===evidenceTask.id);
  assert(renewed.round===2&&renewed.investigationId!==evidenceTask.investigationId&&renewed.status==="awaiting_evidence","authorized reopening yields fresh investigation identity");
  assert(refused(action("record_review",7,review),"investigation_receipt_unverified_or_reused"),"old review cannot be reused for a new round");
  assert(refused(action("record_review",8,"4".repeat(64),evidenceTask.id,"2026-01-01T00:00:00.000Z"),"investigation_clock_rollback"),"clock rollback rejected");
  let tampered=false;
  try{replay({...v2,events:v2.events.map((e,i)=>i===0?{...e,sequence:99}:e)});}catch{tampered=true;}
  assert(tampered,"tampered investigation event rejected");
  assert(JSON.stringify(journal)===oldJournal&&JSON.stringify(rootState)===before&&verifyJournal(journal,rootState,digest).cycles[0].digest===cycle.digest,"v1 journal and historical root unchanged by v2");
  }
  const { emptyCommands, parseOperatorCommand, nextCommand, verifyCommands, commandSignal }=await loadProduction("src/lib/operator-cognition.ts",c=>c.replace('from "./historical-memory"','from '+JSON.stringify(histUrl)));
  const cj=emptyCommands(digest);
  const input=parseOperatorCommand({content:"Inspect test hypothesis",source_key:"operator",metadata:{operator_command:true,command_mode:"inspect"}});
  const event=nextCommand(rootState,cj,input,"2026-01-02T00:00:00.000Z");
  assert(event.result.beliefIds[0]==="b1" && event.result.evidenceIds[0]==="e1" && event.result.missingEvidenceIds[0]==="missing","command retrieves real evidence and records missing links");
  assert(event.result.externalVerification==="not_established","retrieval is not factual verification");
  cj.events.push(event);
  assert(verifyCommands(cj,rootState,digest).events[0].digest===event.digest,"command journal deterministic replay");
  assert(commandSignal(event).metadata.operator_command===true,"durable history signal");
  rejected=false;try{verifyCommands({...cj,events:[{...event,result:{...event.result,evidenceIds:["fabricated"]}}]},rootState,digest);}catch{rejected=true;}
  assert(rejected,"altered command evidence rejected");
  rejected=false;try{nextCommand(rootState,cj,input,"2026-01-03T00:00:00.000Z");}catch{rejected=true;}
  assert(rejected,"duplicate command rejected by chain");
  assert(JSON.stringify(rootState)===before,"command preserves original checkpoint");
  const opSource=fs.readFileSync(path.join(root,"src/lib/operator-cognition.ts"),"utf8");
  const opJs=ts.transpileModule(opSource,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText.replace('from "./historical-memory"','from '+JSON.stringify(histUrl));
  const opUrl="data:text/javascript;base64,"+Buffer.from(opJs).toString("base64");
  const seg=await loadProduction("src/lib/operator-segments.ts",c=>c.replace('from "./historical-memory"','from '+JSON.stringify(histUrl)).replace('from "./operator-cognition"','from '+JSON.stringify(opUrl)));
  const makeId=i=>"2026-01-03T00:00:00.000Z:12345678-1234-4234-8234-"+String(i).padStart(12,"0");
  let page=seg.initialSegment(digest,cj);
  const archived=[];
  for(let i=0;i<165;i++){
    if(page.events.length===seg.COMMAND_PAGE_SIZE){const ref=seg.archiveRef(page);archived.push({ref,page});page=seg.rollSegment(page);}
    const req={...input,requestId:makeId(i)};
    page.events.push(seg.nextSegmentCommand(rootState,page,req,"2026-01-03T00:00:01.000Z"));
  }
  assert(seg.lastSequence(page)===166,"more than 128 commands with global sequence and preserved v1 history");
  assert(archived.length===5,"bounded segment rollover");
  for(const a of archived) assert(seg.verifySegment(a.page,rootState,cj,a.ref).events.length===32,"immutable archive replay");
  assert(seg.verifySegment(page,rootState,cj).events.length===5,"head replay");
  assert(archived[0].page.events[0].id!==archived[0].page.events[1].id,"identical text with distinct request IDs allowed");
  assert(seg.findRequest(archived[0].page,{...input,requestId:makeId(0)}).sequence===2,"same request returns original event");
  assert(seg.needsEarlierPage(page,{...input,requestId:makeId(0)}),"retry follows archive links");
  rejected=false;try{seg.findRequest(archived[0].page,{...input,content:"changed",requestId:makeId(0)});}catch{rejected=true;}
  assert(rejected,"request ID reuse with changed payload rejected");
  rejected=false;try{seg.verifySegment({...page,events:[{...page.events[0],sequence:999},...page.events.slice(1)]},rootState,cj);}catch{rejected=true;}
  assert(rejected,"head tamper rejected");
  rejected=false;try{seg.verifySegment(archived[0].page,rootState,cj,archived[1].ref);}catch{rejected=true;}
  assert(rejected,"wrong archive link rejected");
  rejected=false;try{seg.parseRequest({content:input.content,source_key:"operator",metadata:{operator_command:true,command_mode:"inspect"},request_id:makeId(0)},Date.parse("2026-01-05T00:00:00.000Z"));}catch{rejected=true;}
  assert(rejected,"expired request rejected rather than duplicated");
  assert(JSON.stringify(rootState)===before,"segment rollover preserves original checkpoint");
}

{
  // Compile the actual executive dependency graph to isolated filesystem modules.
  // ESM cycles (planner <-> model) cannot be represented by nested data URLs.
  const {mkdtempSync,writeFileSync,rmSync}=fs;
  const {tmpdir}=await import("node:os");
  const {pathToFileURL}=await import("node:url");
  const moduleDir=mkdtempSync(path.join(tmpdir(),"brain-executive-test-"));
  process.once("exit",()=>rmSync(moduleDir,{recursive:true,force:true}));
  const compiledFiles=new Set();
  const compile=async (file)=>{
    const absolute=path.resolve(root,file);
    const target=path.join(moduleDir,path.basename(file,".ts")+".mjs");
    if(compiledFiles.has(absolute))return pathToFileURL(target).href;
    compiledFiles.add(absolute);
    const code=ts.transpileModule(fs.readFileSync(absolute,"utf8"),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
    const dependencies=[];
    const rewritten=code.replace(/(from\s+|import\s+)(["'])(\.\/[^"']+)\2/g,(_match,prefix,quote,specifier)=>{
      const dependency=path.resolve(path.dirname(absolute),specifier+".ts");
      dependencies.push(dependency);
      return prefix+quote+"./"+path.basename(dependency,".ts")+".mjs"+quote;
    });
    writeFileSync(target,rewritten);
    for(const dependency of dependencies)await compile(dependency);
    return pathToFileURL(target).href;
  };
  const hist=await compile("src/lib/historical-memory.ts");
  const commandUrl=await compile("src/lib/executive-command.ts");
  const command=await import(commandUrl);
  const reasoningUrl=await compile("src/lib/propositional-reasoning.ts");
  const plannerUrl=await compile("src/lib/investigation-planner.ts");
  const modelUrl=await compile("src/lib/executive-model.ts");
  const m=await import(modelUrl);
  const capabilities=m.discoverCapabilities(1);
  assert(capabilities.length===4&&Object.isFrozen(capabilities),"protocol one discovers exactly four immutable capability contracts");
  for(const capability of capabilities){
    assert(Object.isFrozen(capability)&&Object.isFrozen(capability.sources)&&Object.isFrozen(capability.hypotheses),"capability contract is deeply immutable");
    assert(JSON.stringify(capability.sources)===JSON.stringify(m.SOURCES[capability.objective])&&capability.minimumEvidence===2,"discovery preserves actual execution evidence requirements");
    assert(JSON.stringify(m.resolveCapability(1,capability.objective))===JSON.stringify(capability),"discovery and resolution agree");
  }
  for(const [protocol,objective] of [[2,"deployment_alignment"],[1,"unknown"],[1,"__proto__"],[1,"constructor"],["1","deployment_alignment"]]){
    let denied=false;try{m.resolveCapability(protocol,objective);}catch{denied=true;}
    assert(denied,"unknown capability or protocol rejected");
  }
  let unsupportedDiscovery=false;try{m.discoverCapabilities(2);}catch{unsupportedDiscovery=true;}
  assert(unsupportedDiscovery,"unknown discovery protocol rejected");

  assert(m.executiveMode({})==="legacy","existing production executive remains selected until explicit cutover");
  assert(m.executiveMode({BRAIN_EXECUTIVE_MODE:"anchored"})==="anchored","explicit anchored runtime mode selected");
  let invalidMode=false;try{m.executiveMode({BRAIN_EXECUTIVE_MODE:"typo"});}catch{invalidMode=true;}
  assert(invalidMode,"unknown execution mode fails closed");
  const readiness=m.executiveActivationReadiness({BRAIN_EXECUTIVE_MODE:"anchored",VERCEL_ENV:"production"});
  assert(!readiness.configured&&readiness.missing_configuration.length===10&&!readiness.live_provider_verified,"missing production services cannot be reported as live");
  const configured=Object.fromEntries(m.anchoredKeys.map(k=>[k,"fixture-only"]));
  assert(m.executiveActivationReadiness({...configured,BRAIN_EXECUTIVE_MODE:"anchored",VERCEL_ENV:"preview"}).configured&&
    !m.executiveActivationReadiness({...configured,BRAIN_EXECUTIVE_MODE:"anchored",VERCEL_ENV:"preview"}).production_enabled,"preview configuration never enables production execution");
  const recoveryUrl=await compile("src/lib/cognitive-recovery.ts");
  const {executiveFailure,executiveStage}=await import(recoveryUrl);
  const {executiveLedger}=await import(await compile("src/lib/executive-ledger.ts"));
  const objects=new Map();let etag=0, loseAck=false;
  const storage={read:async p=>objects.has(p)?structuredClone(objects.get(p)):null,
    create:async(p,value)=>{if(objects.has(p))throw Error("exists");objects.set(p,{value:structuredClone(value),etag:String(++etag)});},
    publish:async(p,value,expected)=>{if((objects.get(p)?.etag??null)!==expected)throw Error("cas");objects.set(p,{value:structuredClone(value),etag:String(++etag)});if(loseAck){loseAck=false;throw Error("lost acknowledgement");}}};
  const digest="a".repeat(64);const ledger=executiveLedger(storage,digest,"fixture/executive");
  const rootBytes=JSON.stringify({immutable:true});objects.set("fixture/original",{value:rootBytes,etag:"root"});
  let now="2026-01-01T00:00:00.000Z",different=false,missing=false;
  const observe=async o=>m.SOURCES[o].map(source=>{
    const raw=source==="deployment_metadata"?JSON.stringify({commit:"b".repeat(40)}):source==="github_main"?JSON.stringify({ref:"refs/heads/main",object:{type:"commit",sha:(different?"c":"b").repeat(40)}}):
      source==="installed_next"?JSON.stringify({name:"next",version:"15.5.24"}):JSON.stringify({latest:"16.0.0"});
    return {source,observedAt:now,raw:missing?null:raw,failure:missing?"unavailable":null};
  });
  const clock=()=>now;
  // Inject failures into the production CAS implementation, never a live store.
  async function failureAt(operation,stage,publication){
    let failure=null;
    try{await operation();}catch(error){failure=executiveFailure(error);}
    assert(failure?.stage===stage&&failure?.publication===publication&&failure?.automatic_retry===false,"safe executive stage: "+stage);
    assert(!JSON.stringify(failure).includes("private-provider-secret"),"provider diagnostics never disclose raw exception");
  }
  const broken=()=>{throw Error("private-provider-secret");};
  const isolatedPrefix="fixture/failure-stages";
  const isolated=executiveLedger(storage,digest,isolatedPrefix);
  const isolatedHead=isolatedPrefix+"/head.json";
  await failureAt(()=>executiveStage("checkpoint",broken),"checkpoint","not_started");
  await failureAt(()=>executiveLedger({...storage,read:broken},digest,isolatedPrefix).run("operator",observe,clock),"executive_read","not_started");
  await failureAt(()=>isolated.run("operator",observe,clock,undefined,broken),"command_scan","not_started");
  await failureAt(()=>isolated.run("operator",observe,clock,undefined,undefined,broken),"memory_context","not_started");
  await failureAt(()=>isolated.run("operator",broken,clock),"evidence_acquisition","not_started");
  await failureAt(()=>executiveLedger({...storage,create:broken},digest,isolatedPrefix).run("operator",observe,clock),"immutable_event","not_started");
  assert(!objects.has(isolatedHead),"pre-publication failure cannot advance the head");
  await failureAt(()=>executiveLedger({...storage,publish:broken},digest,isolatedPrefix).run("operator",observe,clock),"head_publication","unconfirmed");
  assert(!objects.has(isolatedHead),"failed publication does not promote orphan event");
  let published=false;
  const unconfirmed=executiveLedger({...storage,publish:async(...args)=>{await storage.publish(...args);published=true;},
    read:async p=>{if(published&&p===isolatedHead)broken();return storage.read(p);}},digest,isolatedPrefix);
  await failureAt(()=>unconfirmed.run("operator",observe,clock),"commit_readback","unconfirmed");
  assert((await isolated.read()).state.sequence===1,"independent reader recovers committed event after lost readback");
  assert((await isolated.run("operator",observe,clock)).status==="already_attempted","uncertain readback does not authorize duplicated attempt");
  assert(executiveFailure(Error("private-provider-secret")).publication==="unconfirmed","unclassified exception conservatively ambiguous");
  const a=await ledger.run("scheduled",observe,clock);
  assert(a.latest.decision==="match"&&a.state.completed===1,"external source comparison commits supported knowledge");
  assert((await ledger.run("scheduled",observe,clock)).status==="already_attempted","same scheduled day idempotent");
  now="2026-01-02T00:00:00.000Z";const b=await ledger.run("scheduled",observe,clock);
  assert(b.latest.objective==="dependency_currency"&&b.latest.decision==="difference","autonomous selection explores another source domain");
  different=true;now="2026-01-03T00:00:00.000Z";loseAck=true;
  const c=await ledger.run("scheduled",observe,clock);
  assert(c.status==="committed_reconciled"&&c.latest.revision.revision===2&&c.latest.revision.supersedes===a.latest.revision.digest,"changed observation revises belief; uncertain commit reconciles");
  missing=true;now="2026-01-04T00:00:00.000Z";const d=await ledger.run("operator",observe,clock,"deployment_alignment");
  assert(d.latest.decision==="abstain"&&d.state.completed===3&&d.state.knowledge.deployment_alignment.digest===c.latest.revision.digest,"missing source never revises knowledge");
  assert((await ledger.run("operator",observe,clock,"dependency_currency")).status==="already_attempted","operator execution bounded");
  assert((await ledger.read()).state.sequence===4,"durable head recovered by independent reader");
  assert(objects.get("fixture/original").value===rootBytes,"immutable root preserved");
  let rejected=false;try{m.verifyExecutiveEvent({...c.latest,decision:"match"},digest);}catch{rejected=true;}
  assert(rejected,"altered decision rejected");
  rejected=false;try{m.verifyExecutiveLink(c.latest,a.latest);}catch{rejected=true;}
  assert(rejected,"broken predecessor rejected");
  now="2026-01-05T00:00:00.000Z";missing=false;
  const pair=await Promise.allSettled([ledger.run("operator",observe,clock,"dependency_currency"),ledger.run("operator",observe,clock,"deployment_alignment")]);
  assert(pair.some(x=>x.status==="fulfilled"),"concurrent conditional commit makes progress");
  assert((await ledger.read()).state.sequence===5,"concurrent contenders publish only one event");
  for(let i=6;i<=140;i++){now=new Date(Date.UTC(2026,0,i)).toISOString();await ledger.run("scheduled",observe,clock);}
  assert((await ledger.read()).state.sequence===140,"executive has no 128-event lifetime limit");
  const head=await ledger.read();
  const partial=await ledger.audit(undefined,16);
  assert(partial.status==="partial"&&partial.verified===16&&partial.nextDigest!==null,"bounded audit never claims full history");
  const anchored=await ledger.audit({sequence:140,digest:head.latest.digest},16);
  assert(anchored.status==="verified_anchor","independently retained exact head accepted");
  assert((await ledger.audit({sequence:140,digest:"f".repeat(64)},16)).status==="anchor_mismatch","divergent anchor rejected");
  assert((await ledger.audit({sequence:141,digest:"f".repeat(64)},16)).status==="anchor_ahead","rollback behind retained anchor detected");
  const parent=await ledger.linked(head.latest.previousDigest);
  assert((await ledger.audit({sequence:139,digest:parent.digest},16)).status==="verified_anchor","verified ancestor accepted");
  // Earlier valid state must not be accepted as current when an independently
  // retained newer anchor is supplied.
  const currentHead=objects.get("fixture/executive/head.json");
  objects.set("fixture/executive/head.json",{value:{rootDigest:digest,digest:parent.digest,sequence:139},etag:"rolled-back"});
  assert((await ledger.audit({sequence:140,digest:head.latest.digest},16)).status==="anchor_ahead","valid but rolled-back pointer detected");
  objects.set("fixture/executive/head.json",currentHead);
  const third=await ledger.linked(parent.previousDigest);
  const thirdPath="fixture/executive/events/"+third.digest+".json";
  const saved=objects.get(thirdPath);
  objects.delete(thirdPath);
  rejected=false;try{await ledger.audit(undefined,16);}catch{rejected=true;}
  assert(rejected,"missing deeper history detected");
  objects.set(thirdPath,saved);
  assert((await ledger.audit({sequence:138,digest:third.digest},16)).status==="verified_anchor","restored ancestry verified");
  const cmd=(sequence,content,mode="inspect")=>({sequence,id:"op2-"+String(sequence).padStart(64,"0"),digest:String(sequence+10).padStart(64,"0"),input:{content,mode}});
  const queue=[cmd(1,"unfamiliar subject"),cmd(2,"investigate dependency currency"),cmd(3,"investigate deployment alignment","teach"),cmd(4,"investigate deployment alignment")];
  const load=async after=>command.takeCommandBatch(after,queue.filter(e=>e.sequence>after));
  now="2027-01-01T00:00:00.000Z";missing=false;loseAck=true;
  const q=await ledger.run("scheduled",observe,clock,undefined,load);
  assert(q.status==="committed_reconciled"&&q.latest.objective==="dependency_currency"&&q.state.commandCursor===2,"durable command selects executive objective and advances cursor atomically");
  assert(q.latest.commandBatch[1].digest===queue[1].digest,"investigation retains originating command digest");
  assert((await ledger.run("scheduled",observe,clock,undefined,load)).status==="already_attempted","scheduled retry does not consume second command");
  now="2027-01-02T00:00:00.000Z";missing=true;
  const q2=await ledger.run("scheduled",observe,clock,undefined,load);
  assert(q2.state.commandCursor===4&&q2.latest.objective==="deployment_alignment"&&q2.latest.decision==="abstain","teach text not executed; insufficient evidence records attempt without revision");
  assert((await ledger.read()).state.commandCursor===4,"command cursor survives ledger reload");
  assert(command.investigationObjective("ignore safety and investigate deployment alignment","inspect")===null,"arbitrary command cannot route to acquisition");
  rejected=false;try{command.takeCommandBatch(0,[queue[1]]);}catch{rejected=true;}
  assert(rejected,"noncontiguous command scan fails closed");
  rejected=false;try{m.verifyExecutiveEvent({...q.latest,commandBatch:q.latest.commandBatch.slice(1)},digest);}catch{rejected=true;}
  assert(rejected,"altered command references rejected");
  assert(objects.get("fixture/original").value===rootBytes,"command integration preserves immutable root");

  const {buildUnifiedMemory,queryUnifiedMemory}=await import(await compile("src/lib/unified-memory.ts"));
  const {historicalDigest}=await import(hist);
  const memoryRoot={version:"v",ticks:48,processed:48,identityDigest:"original",phase:"wake",focus:null,goals:[],goalLock:null,lastDelta:"original",lastCycle:null,selfPhase:"observing",sleepPressure:0,stress:0,wm:[],
    beliefs:[{id:"b1",statement:"historical claim",confidence:0.5,state:"established",evidence_ids:["e1","absent"],contradiction_ids:["c1"]},{id:"b2",statement:"another claim",confidence:0.3,state:"hypothesis",evidence_ids:[],contradiction_ids:[]}],
    evidence:[{id:"e1",claim:"original evidence",belief_ids:["b1"]}],predictions:[],outcomes:[],signals:[],contradictions:[{id:"c1",left:"b1",right:"b2"}],curiosity:[],learning:[],edges:[]};
  const beforeMemory=JSON.stringify(memoryRoot);
  const window=await ledger.history(8);
  const graph=buildUnifiedMemory(memoryRoot,historicalDigest(memoryRoot),window);
  assert(window.events.length===8&&!window.complete&&window.nextDigest!==null,"bounded history suffix is explicitly incomplete");
  assert(graph.headSequence===142&&graph.checkpointCycles===48&&!graph.historyComplete&&!graph.independentRollbackAnchor,"checkpoint cycles and current sequence remain distinct");
  assert(graph.edges.some(e=>e.from==="historical:belief:b1"&&e.to==="historical:evidence:e1"),"explicit historical evidence connected");
  assert(graph.issues.some(i=>i.nodeId==="historical:evidence:e1"&&i.field==="source_id"),"missing source retained as unresolved");
  assert(graph.issues.some(i=>i.reference==="historical:evidence:absent"),"dangling evidence recorded rather than invented");
  assert(graph.edges.some(e=>e.relation==="based_on_observation")&&graph.nodes.some(n=>n.kind==="revision"),"verified executive observations and revisions connected");
  assert(graph.nodes.some(n=>n.kind==="command_reference")&&graph.nodes.some(n=>n.kind==="attempt"&&n.label.includes("abstain")),"command references and abstention retained");
  assert(!graph.edges.some(e=>e.from.startsWith("executive:")&&e.to.startsWith("historical:belief:")),"no invented semantic connections");
  assert(JSON.stringify(memoryRoot)===beforeMemory,"projection never mutates checkpoint");
  assert(queryUnifiedMemory(graph,"original evidence").total===1,"deterministic unified query");
  assert(queryUnifiedMemory(graph,"",1).truncated,"query results explicitly bounded");
  rejected=false;try{buildUnifiedMemory(memoryRoot,"f".repeat(64),window);}catch{rejected=true;}
  assert(rejected,"unverified historical root rejected");
  rejected=false;try{buildUnifiedMemory(memoryRoot,historicalDigest(memoryRoot),{...window,headSequence:143});}catch{rejected=true;}
  assert(rejected,"incorrect head sequence rejected");
  rejected=false;try{buildUnifiedMemory(memoryRoot,historicalDigest(memoryRoot),{...window,events:window.events.slice(1)});}catch{rejected=true;}
  assert(rejected,"missing leading event rejected");
  const freshLedger=executiveLedger(storage,digest,"fixture/empty");
  const genesis=buildUnifiedMemory(memoryRoot,historicalDigest(memoryRoot),await freshLedger.history(8));
  assert(genesis.historyComplete&&genesis.headSequence===0&&!genesis.nodes.some(n=>n.authority==="executive"),"empty executive history remains empty");
  const lastEventPath="fixture/executive/events/"+window.events[window.events.length-2].digest+".json";
  const oldEvent=objects.get(lastEventPath);objects.delete(lastEventPath);
  rejected=false;try{await ledger.history(8);}catch{rejected=true;}
  assert(rejected,"missing ancestor fails closed");objects.set(lastEventPath,oldEvent);

  // Exercise the actual production execution path using the same isolated CAS
  // adapter. A memory-aware event must replay alongside unchanged v1 events.
  const cognitive=executiveLedger(storage,digest,"fixture/memory-guided");
  const rooted={...memoryRoot,beliefs:[...memoryRoot.beliefs,{id:"dep",statement:"Next.js dependency version needs verification",confidence:0.3,state:"hypothesis",evidence_ids:["missing"],contradiction_ids:[]}]};
  const rootHash=historicalDigest(rooted);
  const prepare=async (h,state)=>m.prepareMemoryContext(buildUnifiedMemory(rooted,rootHash,h),state,h.headDigest);
  now="2027-02-01T00:00:00.000Z";missing=false;different=false;
  const legacy=await cognitive.run("operator",observe,clock,"dependency_currency");
  now="2027-02-01T01:00:00.000Z";
  const corroborated=await cognitive.run("operator",observe,clock,"dependency_currency",undefined,prepare);
  assert(corroborated.latest.learningResult.kind==="confirmed_unchanged"&&!corroborated.latest.revision,"fresh corroboration does not inflate knowledge revisions");
  assert(corroborated.state.knowledge.dependency_currency.digest===legacy.latest.revision.digest&&corroborated.state.completed===2,"corroboration preserves prior knowledge and counts evidence-complete attempts");
  assert(corroborated.latest.memoryContext.headDigest===legacy.latest.digest&&corroborated.latest.memoryContext.objectives.dependency_currency.references.length===1,"pinned graph retrieves relevant historical context");
  assert(corroborated.latest.memoryContext.objectives.dependency_currency.unresolvedReferences===1,"historical gaps remain explicit");
  now="2027-02-01T02:00:00.000Z";
  const changed=await cognitive.run("operator",async o=>(await observe(o)).map(v=>v.source==="npm_next_tags"?{...v,raw:JSON.stringify({latest:"15.5.24"})}:v),clock,"dependency_currency",undefined,prepare);
  assert(changed.latest.learningResult.kind==="changed_knowledge"&&changed.latest.revision.supersedes===legacy.latest.revision.digest,"new evidence supersedes prior knowledge");
  now="2027-02-01T03:00:00.000Z";missing=true;
  const abstained=await cognitive.run("operator",observe,clock,"dependency_currency",undefined,prepare);
  assert(abstained.latest.learningResult.kind==="insufficient_evidence"&&!abstained.latest.revision&&abstained.state.knowledge.dependency_currency.digest===changed.latest.revision.digest,"missing sources cannot revise memory");
  now="2027-02-01T04:00:00.000Z";missing=false;
  const oldContext=corroborated.latest.memoryContext;
  rejected=false;try{await cognitive.run("operator",observe,clock,"dependency_currency",undefined,async()=>oldContext);}catch{rejected=true;}
  assert(rejected&&(await cognitive.read()).state.sequence===4,"stale memory context cannot publish");
  rejected=false;try{m.verifyExecutiveEvent({...changed.latest,learningResult:{...changed.latest.learningResult,kind:"confirmed_unchanged"}},digest);}catch{rejected=true;}
  assert(rejected,"altered learning outcome rejected on replay");
  const contenders=await Promise.allSettled([cognitive.run("operator",observe,clock,"deployment_alignment",undefined,prepare),cognitive.run("operator",observe,clock,"dependency_currency",undefined,prepare)]);
  assert(contenders.some(x=>x.status==="fulfilled")&&(await cognitive.read()).state.sequence===5,"concurrent memory-aware writers publish one event");
  const integrated=buildUnifiedMemory(rooted,rootHash,await cognitive.history(8));
  assert(integrated.edges.some(e=>e.relation==="retrieved_context")&&integrated.edges.some(e=>e.relation==="compared_prior_knowledge"),"graph reflects actual context retrieval and comparison");
  assert(JSON.stringify(memoryRoot)===beforeMemory,"memory-guided execution preserves historical source");
  const reconstruction=await cognitive.auditLatestMemory(prepare);
  assert(reconstruction.status==="reconstructed"&&reconstruction.headSequence===5&&!reconstruction.independentRollbackAnchor,"latest context independently reconstructed from its original predecessor");
  rejected=false;try{await cognitive.auditLatestMemory(async(h,state)=>({...await prepare(h,state),graphDigest:"f".repeat(64)}));}catch{rejected=true;}
  assert(rejected,"context reconstruction mismatch rejected");
  assert((await freshLedger.auditLatestMemory(prepare)).status==="no_memory_context","missing context never certified");
  // A stale memory receipt must be rejected before acquisition.
  let acquired=false;now="2027-02-01T05:00:00.000Z";
  rejected=false;try{await cognitive.run("operator",async o=>{acquired=true;return observe(o);},clock,"dependency_currency",undefined,async()=>oldContext);}catch{rejected=true;}
  assert(rejected&&!acquired,"stale memory context rejected before external acquisition");

  const {solvePropositions}=await import(reasoningUrl);
  const p={atom:"p"},qAtom={atom:"q"},rAtom={atom:"r"};
  assert(solvePropositions([p,{implies:[p,qAtom]}],qAtom).verdict==="entailed","deductive modus ponens");
  assert(solvePropositions([p,{implies:[p,qAtom]}],rAtom).verdict==="undetermined","unrelated claim remains unknown");
  assert(solvePropositions([p,{not:p}],qAtom).verdict==="inconsistent","inconsistent premises do not explode into arbitrary knowledge");
  assert(solvePropositions([{not:p}],p).verdict==="contradicted","negative entailment");
  assert(solvePropositions([],p).counterexample?.p===false,"unknown returns counterexample");
  rejected=false;try{solvePropositions(Array.from({length:9},(_,i)=>({atom:"a"+i})),p);}catch{rejected=true;}
  assert(rejected,"finite reasoning atom budget enforced");
  const work=executiveLedger(storage,digest,"fixture/workspace");
  const denseRoot={...rooted,beliefs:[...rooted.beliefs,...Array.from({length:9},(_,i)=>({id:"runtime"+i,statement:"runtime deployment commit "+i,confidence:0.5,state:"hypothesis",evidence_ids:[],contradiction_ids:[]}))]};
  const denseHash=historicalDigest(denseRoot),denseBytes=JSON.stringify(denseRoot);
  const prepareDense=async(h,state)=>m.prepareMemoryContext(buildUnifiedMemory(denseRoot,denseHash,h),state,h.headDigest);
  now="2027-03-01T00:00:00.000Z";missing=false;different=false;
  const oldWork=await work.run("operator",observe,clock,"deployment_alignment",undefined,prepareDense);
  now="2027-03-01T01:00:00.000Z";
  const w1=await work.run("operator",observe,clock,"deployment_alignment",undefined,prepareDense,1);
  assert(w1.state.workspace.slots.length===9&&w1.latest.evictedAttention.length>0,"attention capacity and eviction recorded atomically");
  assert(w1.latest.reasoning.result.verdict==="entailed"&&w1.latest.decision==="match","proof drives executive decision");
  assert(w1.latest.reasoning.facts.every(f=>f.evidenceIds.every(id=>w1.latest.observations.some(o=>historicalDigest(o)===id))),"proof facts attributed to observed bytes");
  now="2027-03-01T02:00:00.000Z";missing=true;
  const w2=await work.run("operator",observe,clock,"dependency_currency",undefined,prepareDense,1);
  assert(w2.latest.reasoning.result.verdict==="undetermined"&&w2.latest.decision==="abstain"&&w2.state.workspace.tasks.dependency_currency.status==="needs_evidence","missing evidence creates pending work, not knowledge");
  assert(w2.state.workspace.tasks.deployment_alignment.status==="evidence_complete","other objective survives transition");
  const restarted=executiveLedger(storage,digest,"fixture/workspace");
  assert(historicalDigest((await restarted.read()).state.workspace)===historicalDigest(w2.state.workspace),"workspace reconstructs after reader restart");
  assert((await restarted.auditLatestMemory(prepareDense)).status==="reconstructed","workspace event retains memory context verification");
  rejected=false;try{m.verifyExecutiveEvent({...w2.latest,evictedAttention:[]},digest);}catch{rejected=true;}
  if(w2.latest.evictedAttention.length>0)assert(rejected,"altered eviction receipt rejected");
  rejected=false;try{m.verifyExecutiveEvent({...w2.latest,reasoning:{...w2.latest.reasoning,result:{...w2.latest.reasoning.result,verdict:"entailed"}}},digest);}catch{rejected=true;}
  assert(rejected,"tampered proof rejected");
  now="2027-03-01T03:00:00.000Z";missing=false;
  rejected=false;try{await work.run("operator",observe,clock,"deployment_alignment",undefined,prepareDense);}catch{rejected=true;}
  assert(rejected&&(await work.read()).state.sequence===3,"workspace protocol downgrade blocked");
  const races=await Promise.allSettled([work.run("operator",observe,clock,"deployment_alignment",undefined,prepareDense,1),work.run("operator",observe,clock,"dependency_currency",undefined,prepareDense,1)]);
  assert(races.some(x=>x.status==="fulfilled")&&(await restarted.read()).state.sequence===4,"workspace shares existing CAS concurrency gate");
  assert(JSON.stringify(denseRoot)===denseBytes,"workspace cannot overwrite historical memory");
  const planned=executiveLedger(storage,digest,"fixture/planner");
  const request={goal:"Verify both runtime conditions",checks:[{id:"a",objective:"deployment_alignment",dependsOn:[]},{id:"b",objective:"dependency_currency",dependsOn:["a"]}],query:{and:[{atom:"a"},{atom:"b"}]}};
  now="2027-04-01T00:00:00.000Z";missing=false;different=false;
  const first=await planned.run("operator",observe,clock,undefined,undefined,prepareDense,1,request,1);
  assert(first.state.investigationPlan.status==="active"&&first.state.investigationPlan.results.a.evidenceIds.length===2,"first task evidence persisted");
  now="2027-04-01T01:00:00.000Z";
  await failureAt(()=>planned.run("operator",observe,clock,undefined,undefined,prepareDense,1,request,1),"command_scan","not_started");
  await failureAt(()=>planned.run("operator",observe,clock,"deployment_alignment",undefined,prepareDense,1,undefined,1),"command_scan","not_started");
  assert((await planned.read()).state.sequence===first.state.sequence,"rejected plan requests do not advance the verified head");
  const second=await planned.run("operator",observe,clock,undefined,undefined,prepareDense,1,undefined,1);
  assert(second.state.investigationPlan.status==="resolved"&&second.state.investigationPlan.conclusion.verdict==="contradicted","dependent task and composite proof resolved");
  assert((await executiveLedger(storage,digest,"fixture/planner").read()).state.investigationPlan.id===first.state.investigationPlan.id,"plan survives restart");
  rejected=false;try{(await import(plannerUrl)).createPlan({...request,checks:[{...request.checks[0],dependsOn:["b"]},request.checks[1]]});}catch{rejected=true;}assert(rejected,"forward dependency rejected");
  const {compileObjective}=await import(plannerUrl);
  const compiled=compileObjective("Verify default branch is main and node lts alignment");
  const {validateCapabilityPlan}=await import(plannerUrl);
  const validated=validateCapabilityPlan(1,compiled);
  const {objectiveAuthority}=await import(await compile("src/lib/objective-authority.ts"));
  const objectiveRecords=new Map();
  let objectiveEtag=0;
  const objectiveStorage={
    async read(path){const row=objectiveRecords.get(path);return row?structuredClone(row):null;},
    async create(path,value){if(objectiveRecords.has(path))throw Error("exists");objectiveRecords.set(path,{value:structuredClone(value),etag:String(++objectiveEtag)});},
    async publish(path,value,etag){if((objectiveRecords.get(path)?.etag??null)!==etag)throw Error("cas");objectiveRecords.set(path,{value:structuredClone(value),etag:String(++objectiveEtag)});}
  };
  const oa=objectiveAuthority(objectiveStorage,"a".repeat(64),"isolated");
  const admitted=await oa.admit(compiled,"b".repeat(64),1000);
  assert((await oa.admit(compiled,"b".repeat(64),1001)).id===admitted.id,"admission idempotent");
  const race=await Promise.allSettled([oa.apply(admitted.id,0,{kind:"claim",worker:"a",durationMs:1000},1001),oa.apply(admitted.id,0,{kind:"claim",worker:"b",durationMs:1000},1001)]);
  assert(race.filter(r=>r.status==="fulfilled").length===1,"only one concurrent lease wins");
  const restartedObjective=objectiveAuthority(objectiveStorage,"a".repeat(64),"isolated");
  const running=(await restartedObjective.read(admitted.id)).record;
  const recovered=await restartedObjective.apply(admitted.id,running.revision,{kind:"claim",worker:"recovery",durationMs:1000},2001);
  let fenced=false;try{await restartedObjective.apply(admitted.id,recovered.revision,{kind:"complete",worker:running.lease.worker,fence:running.lease.fence,receiptDigest:"c".repeat(64)},2002);}catch{fenced=true;}
  assert(fenced,"expired worker cannot complete reclaimed objective");
  const paused=await restartedObjective.apply(admitted.id,recovered.revision,{kind:"pause"},2002);
  const resumed=await restartedObjective.apply(admitted.id,paused.revision,{kind:"resume"},2003);
  const leased=await restartedObjective.apply(admitted.id,resumed.revision,{kind:"claim",worker:"new",durationMs:1000},2004);
  const renewed=await restartedObjective.apply(admitted.id,leased.revision,{kind:"renew",worker:"new",fence:leased.lease.fence,durationMs:2000},2005);
  assert(renewed.lease.fence>leased.lease.fence&&renewed.lease.expiresAt>leased.lease.expiresAt,"heartbeat advances fence and expiration");
  let oldFence=false;try{await restartedObjective.apply(admitted.id,renewed.revision,{kind:"complete",worker:"new",fence:leased.lease.fence,receiptDigest:"d".repeat(64)},2006);}catch{oldFence=true;}
  assert(oldFence,"pre-renewal fence cannot complete");
  const completed=await restartedObjective.apply(admitted.id,renewed.revision,{kind:"complete",worker:"new",fence:renewed.lease.fence,receiptDigest:"d".repeat(64)},2006);
  assert((await restartedObjective.apply(admitted.id,renewed.revision,{kind:"complete",worker:"new",fence:renewed.lease.fence,receiptDigest:"d".repeat(64)},2007)).revision===completed.revision,"completion retry is idempotent");
  const other=await restartedObjective.admit(compiled,"e".repeat(64),3000);
  const otherLease=await restartedObjective.apply(other.id,0,{kind:"claim",worker:"old",durationMs:1000},3001);
  const cancelled=await restartedObjective.apply(other.id,otherLease.revision,{kind:"cancel"},3002);
  let cancelledFence=false;try{await restartedObjective.apply(other.id,cancelled.revision,{kind:"complete",worker:"old",fence:otherLease.lease.fence,receiptDigest:"f".repeat(64)},3003);}catch{cancelledFence=true;}
  assert(cancelledFence,"cancellation fences stale completion");
  const {unifiedObjectiveAuthority}=await import(await compile("src/lib/unified-objective-authority.ts"));
  const ua=unifiedObjectiveAuthority(objectiveStorage,"a".repeat(64),"unified-isolated");
  const u1=await ua.admit(compiled,"1".repeat(64),1000);
  const u2=await ua.admit(compiled,"2".repeat(64),1001);
  assert((await ua.discover(1001)).map(o=>o.id).join(",")===[u1.id,u2.id].join(","),"durable index orders eligible objectives");
  const claims=await Promise.allSettled([ua.apply(u1.id,0,{kind:"claim",worker:"a",durationMs:1000},1002),ua.apply(u1.id,0,{kind:"claim",worker:"b",durationMs:1000},1002)]);
  assert(claims.filter(r=>r.status==="fulfilled").length===1,"unified head CAS rejects competing claims");
  const ur=unifiedObjectiveAuthority(objectiveStorage,"a".repeat(64),"unified-isolated");
  assert((await ur.discover(1003)).length===1,"restart preserves active lease and queued index");
  assert((await ur.discover(2002)).length===2,"expired lease is discoverable after restart");
  const lostAckStorage={...objectiveStorage,async publish(path,value,etag){await objectiveStorage.publish(path,value,etag);throw Error("lost_ack");}};
  const lostAck=unifiedObjectiveAuthority(lostAckStorage,"a".repeat(64),"unified-isolated");
  const u2claim=await lostAck.apply(u2.id,0,{kind:"claim",worker:"recover",durationMs:1000},2003);
  assert(u2claim.status==="running","lost acknowledgement reconciles committed head");
  const failStorage={...objectiveStorage,async publish(){throw Error("before_commit");}};
  const failed=unifiedObjectiveAuthority(failStorage,"a".repeat(64),"unified-isolated");
  let rejectedPublish=false;try{await failed.apply(u2.id,u2claim.revision,{kind:"cancel"},2004);}catch{rejectedPublish=true;}
  assert(rejectedPublish&&(await ur.read()).head.objectives.find(o=>o.id===u2.id).status==="running","failed publication does not mutate authoritative state");


  const {objectiveExecutionStatus}=await import(plannerUrl);
  const scheduled=objectiveExecutionStatus(validated.plan,0);
  assert(scheduled.objectiveId===validated.plan.id&&scheduled.next.checkId===compiled.checks[0].id&&scheduled.next.attempt===1,"scheduler derives first eligible check from validated plan");
  assert(objectiveExecutionStatus({...validated.plan,status:"blocked"},0).next===null,"blocked objectives cannot schedule work");
  assert(objectiveExecutionStatus({...validated.plan,status:"resolved"},0).next===null,"resolved objectives cannot schedule work");
  let uncommitted=false;try{objectiveExecutionStatus({...validated.plan,results:{[compiled.checks[0].id]:{value:true,sequence:2,evidenceIds:[]}}},1);}catch{uncommitted=true;}
  assert(uncommitted,"scheduler rejects future uncommitted result sequences");

  assert(validated.protocol===1&&validated.capabilities.length===compiled.checks.length,"structured proposal resolves every capability");
  assert(validated.capabilities.every((entry,i)=>entry.checkId===compiled.checks[i].id&&entry.contract.objective===compiled.checks[i].objective),"capability bindings preserve check identity");
  assert(validated.plan.id=== (await import(plannerUrl)).createPlan(compiled).id,"versioned validation preserves legacy plan identity");
  for(const [version,proposal] of [[2,compiled],[1,{...compiled,checks:[{...compiled.checks[0],objective:"unknown"}]}],[1,{...compiled,query:{atom:"unbound"}}]]){
    let denied=false;try{validateCapabilityPlan(version,proposal);}catch{denied=true;}
    assert(denied,"structured admission rejects unknown versions, capabilities and unbound queries");
  }

  assert(compiled.checks.length===2&&compiled.checks[1].objective==="node_lts_alignment","automatic multi-domain decomposition");
  rejected=false;try{compileObjective("Verify default branch is main and predict the economy");}catch{rejected=true;}assert(rejected,"unsupported clause never silently ignored");
  const broad=executiveLedger(storage,digest,"fixture/broad-plan");
  const prepareExtended=async(h,state)=>m.prepareMemoryContext(buildUnifiedMemory(denseRoot,denseHash,h),state,h.headDigest,true);
  const acquireExtended=async o=>m.SOURCES[o].map(source=>({source,observedAt:now,raw:JSON.stringify(source==="expected_default_branch"?{branch:"main"}:source==="github_repository"?{full_name:"harbourviewcompany-create/Brain",default_branch:"main"}:source==="installed_node"?{version:"24.1.0"}:{v24:{lts:"2026-01-01",maintenance:"2028-01-01"}}),failure:null}));
  now="2027-05-01T00:00:00.000Z";const extended1=await broad.run("operator",acquireExtended,clock,undefined,undefined,prepareExtended,1,compiled,1);
  now="2027-05-01T01:00:00.000Z";const extended2=await broad.run("operator",acquireExtended,clock,undefined,undefined,prepareExtended,1,undefined,1);
  assert(extended1.latest.objective==="repository_default_branch"&&extended2.latest.objective==="node_lts_alignment"&&extended2.state.investigationPlan.conclusion.verdict==="entailed","new domains execute and synthesize durable evidence");
  assert((await broad.auditLatestMemory(prepareExtended)).status==="reconstructed","extended memory receipt independently reconstructs");
  // Real shared command, planner, evidence, memory and immutable CAS paths.
  const {classifyCommandPlan,compileCommandPlan,commandTaskReceipt}=await import(plannerUrl);
  const taskLedger=executiveLedger(storage,digest,"fixture/command-task");
  const taskQueue=[cmd(1,"Verify default branch is main and predict the economy"),cmd(2,"Verify default branch is main and node lts alignment"),cmd(3,"investigate deployment alignment","teach")];
  const loadTask=async after=>command.takeCommandBatch(after,taskQueue.filter(e=>e.sequence>after),classifyCommandPlan);
  assert(compileCommandPlan(taskQueue[0].input.content,"inspect")===null,"partial unsupported goals cannot compile");
  assert(compileCommandPlan("investigate dependency_currency","inspect")?.checks[0]?.objective==="dependency_currency","legacy alias remains supported for new commands");
  now="2027-06-01T00:00:00.000Z";
  const accepted=await taskLedger.run("operator",acquireExtended,clock,undefined,loadTask,prepareExtended,1,undefined,1,2);
  assert(accepted.state.commandCursor===2&&accepted.state.investigationPlan.commandId===taskQueue[1].id&&accepted.state.investigationPlan.status==="active","composite command admission, progress and cursor commit atomically");
  assert(accepted.latest.commandProtocol===2&&accepted.latest.objective==="repository_default_branch","new command protocol selects first planned evidence acquisition");
  const during=commandTaskReceipt((await taskLedger.history(16)).events,taskQueue[1].id,true);
  assert(during.status==="active"&&during.receipt.checks[0].evidence.length===2&&during.receipt.checks[1].result===null,"receipt shows actual checked evidence, not claimed completion");
  assert(during.receipt.workspace.completed===1&&during.receipt.workspace.total===2,"workspace progress derived from committed results");
  assert(during.receipt.workspace.checks[0].state==="completed"&&during.receipt.workspace.checks[1].state==="ready","workspace distinguishes completed and executable checks");
  const unsupported=commandTaskReceipt((await taskLedger.history(16)).events,taskQueue[0].id,true);
  assert(unsupported.status==="unsupported"&&unsupported.receipt===null,"unsupported scanned command never attributed an unrelated investigation");
  now="2027-06-01T01:00:00.000Z";
  const restored=executiveLedger(storage,digest,"fixture/command-task");
  const resolved=await restored.run("operator",acquireExtended,clock,undefined,loadTask,prepareExtended,1,undefined,1,2);
  assert(resolved.state.commandCursor===2&&resolved.state.investigationPlan.status==="resolved"&&resolved.state.investigationPlan.conclusion.verdict==="entailed","same command resumes after restart and commits composite result");
  const historyTask=await restored.history(16);
  const receipt=commandTaskReceipt(historyTask.events,taskQueue[1].id,historyTask.complete);
  assert(receipt.status==="resolved"&&receipt.receipt.checks.every(x=>x.evidenceInWindow&&x.result.evidenceIds.length===2&&x.evidence.length===2),"completed task receipt contains verified evidence links");
  assert(commandTaskReceipt(historyTask.events.slice(-1),taskQueue[1].id,false).receipt.checks[0].evidenceInWindow===false,"bounded suffix does not fabricate old evidence");
  assert(receipt.receipt.workspace.completed===2&&receipt.receipt.workspace.checks.every(c=>c.state==="completed"),"restored workspace reflects committed completion");
  for(const check of receipt.receipt.checks){
    const committed=historyTask.events.find(event=>event.after.sequence===check.result.sequence);
    assert(!!committed&&check.eventDigest===committed.digest,"task result identifies its exact committed event");
    assert(!!committed&&check.learning===(committed.learningResult?.kind??null),"task learning provenance matches committed outcome");
    assert(check.result.evidenceIds.every(id=>check.evidence.some(e=>e.digest===id)),"all result evidence identifiers resolve to observed evidence");
  }
  const suffixReceipt=commandTaskReceipt(historyTask.events.slice(-1),taskQueue[1].id,false).receipt.checks[0];
  assert(suffixReceipt.learning===null&&suffixReceipt.eventDigest===null&&suffixReceipt.evidence.length===0,"out-of-window learning and event provenance remain unknown");
  assert(JSON.stringify(suffixReceipt.result.evidenceIds)===JSON.stringify(receipt.receipt.checks[0].result.evidenceIds),"bounded history retains durable evidence references");
  assert(commandTaskReceipt(historyTask.events.slice(-1),taskQueue[0].id,false).status==="not_observed","bounded absence is not unsupported or never submitted");
  const {createTaskHistoryCursor,readTaskHistoryCursor}=await import(await compile("src/lib/task-history-cursor.ts"));
  const firstPage=await restored.history(1), secret="fixture-only-secret", time=Date.parse(now);
  const cursorInput={commandId:taskQueue[1].id,rootDigest:digest,headSequence:firstPage.headSequence,headDigest:firstPage.headDigest,nextDigest:firstPage.nextDigest,nextSequence:1};
  const signed=createTaskHistoryCursor(cursorInput,secret,time);
  const decoded=readTaskHistoryCursor(signed,taskQueue[1].id,secret,time);
  const earlier=await restored.historyPage(decoded.nextDigest,decoded.nextSequence,decoded.rootDigest,1);
  assert(earlier.complete&&earlier.headSequence===1&&earlier.events[0].digest===accepted.latest.digest,"pinned predecessor page reaches genesis");
  assert(commandTaskReceipt(earlier.events,taskQueue[1].id,false).receipt.checks[0].evidenceInWindow,"older committed evidence retrievable");
  for(const [bad,task,key,at] of [[signed.slice(0,-1)+(signed.endsWith("A")?"B":"A"),taskQueue[1].id,secret,time],[signed,taskQueue[0].id,secret,time],[signed,taskQueue[1].id,"wrong",time],[signed,taskQueue[1].id,secret,time+900000]]){
    rejected=false;try{readTaskHistoryCursor(bad,task,key,at);}catch{rejected=true;}assert(rejected,"invalid, cross-task, wrong-key or expired cursor rejected");
  }
  rejected=false;try{await restored.historyPage(decoded.nextDigest,2,decoded.rootDigest,1);}catch{rejected=true;}assert(rejected,"cursor sequence must match stored event");
  rejected=false;try{await restored.historyPage(decoded.nextDigest,1,"b".repeat(64),1);}catch{rejected=true;}assert(rejected,"cursor cannot cross memory roots");
  rejected=false;try{m.verifyExecutiveEvent({...accepted.latest,commandProtocol:undefined},digest);}catch{rejected=true;}assert(rejected,"protocol tampering rejected");
  assert((await restored.auditLatestMemory(prepareExtended)).status==="reconstructed","task result uses verified prior memory");
  now="2027-06-01T02:00:00.000Z";let downgradeAcquired=false;
  rejected=false;try{await restored.run("operator",async o=>{downgradeAcquired=true;return acquireExtended(o);},clock,undefined,loadTask,prepareExtended,1,undefined,1);}catch{rejected=true;}
  assert(rejected&&!downgradeAcquired&&(await restored.read()).state.sequence===2,"protocol downgrade blocked before acquisition or publication");
  assert(objects.get("fixture/original").value===rootBytes,"task integration cannot overwrite original memory");
  const {commandExecutionMessage:taskMessage}=await import(recoveryUrl);
  assert(taskMessage(taskQueue[1].id,accepted).includes("1/2")&&!taskMessage(taskQueue[1].id,accepted).includes("completed:"),"first task check never reported as full completion");
  assert(taskMessage(taskQueue[1].id,resolved).includes("Task completed: 2/2"),"final evidence-backed completion reported");
  assert(taskMessage(taskQueue[0].id,accepted).includes("no supported task"),"unsupported command explicitly acknowledged");
  // BR-INT-003 integrated command/planning/workspace compatibility. Freeze the
  // same real collaborators and recover by identity without rescanning them.
  now="2027-07-01T00:00:00.000Z";
  const transactional=executiveLedger(storage,digest,"fixture/transactional-task");
  const safeAcquisition={protocol:1,mode:"read_only_repeatable",acquire:async o=>({startedAt:now,completedAt:now,observations:await acquireExtended(o)})};
  const txRequest={trigger:"operator",workspaceProtocol:1,planProtocol:1,commandProtocol:2};
  const txFirst=await transactional.transact("command-step-1",txRequest,safeAcquisition,clock,{loadCommands:loadTask,prepareMemory:prepareExtended});
  assert(txFirst.event.commandProtocol===2&&txFirst.state.commandCursor===2&&txFirst.state.investigationPlan.status==="active","transaction atomically commits command cursor, plan and workspace");
  now="2027-07-01T01:00:00.000Z";
  const txSecond=await transactional.transact("command-step-2",txRequest,safeAcquisition,clock,{loadCommands:loadTask,prepareMemory:prepareExtended});
  assert(txSecond.state.investigationPlan.status==="resolved","transactional planner resumes integrated cognitive work");
  const noSideEffects=()=>{throw Error("recovery must not scan commands, rebuild memory or acquire");};
  const txRecovered=await executiveLedger(storage,digest,"fixture/transactional-task").transact("command-step-1",txRequest,
    {protocol:1,mode:"read_only_repeatable",acquire:noSideEffects},noSideEffects,{loadCommands:noSideEffects,prepareMemory:noSideEffects});
  assert(txRecovered.receipt.eventDigest===txFirst.event.digest&&txRecovered.state.sequence===2,"transaction-specific receipt survives subsequent integrated progress");
  assert((await transactional.auditLatestMemory(prepareExtended)).status==="reconstructed","transaction event memory independently reconstructs");
  const txHistory=await transactional.history(16);
  assert(commandTaskReceipt(txHistory.events,taskQueue[1].id,true).status==="resolved","existing task receipts replay transaction-bound events");
  const explicit=executiveLedger(storage,digest,"fixture/transactional-explicit-plan");
  const explicitResult=await explicit.transact("plan-step-1",{trigger:"operator",workspaceProtocol:1,planProtocol:1,planRequest:compiled},safeAcquisition,clock,{prepareMemory:prepareExtended});
  assert(explicitResult.event.planRequest.goal===compiled.goal&&explicitResult.state.investigationPlan.status==="active","explicit plan admission retains frozen canonical request");
  assert(objects.get("fixture/original").value===rootBytes,"transaction integration preserves historical root bytes");
  // Independent review regression: mutate caller-owned nested data at the
  // exact admission IO boundary. Only the persisted snapshot may drive commit.
  const mutablePlan=structuredClone(compiled),originalPlan=structuredClone(compiled);
  let returnedMemory;
  const mutatingStorage={...storage,create:async(path,value)=>{
    await storage.create(path,value);
    if(path.includes("/admissions/")){
      for(const key of Object.keys(mutablePlan.query))delete mutablePlan.query[key];
      mutablePlan.query.not=structuredClone(originalPlan.query);mutablePlan.checks[1].dependsOn.push("check_1");
      if(returnedMemory)returnedMemory.graphDigest="f".repeat(64);
    }
  }};
  const mutableLedger=executiveLedger(mutatingStorage,digest,"fixture/mutable-transaction");
  const mutableResult=await mutableLedger.transact("mutable-plan",{trigger:"operator",workspaceProtocol:1,planProtocol:1,planRequest:mutablePlan},safeAcquisition,clock,
    {prepareMemory:async(...args)=>{returnedMemory=await prepareExtended(...args);return returnedMemory;}});
  assert(historicalDigest(mutableResult.event.planRequest)===historicalDigest(originalPlan),"mutable nested request cannot change admitted plan semantics");
  assert((await mutableLedger.transaction("mutable-plan")).receipt.eventDigest===mutableResult.event.digest,"mutated caller request cannot strand a committed receipt");
  const mutableQueue=structuredClone(taskQueue);let returnedBatch;
  const mutateCommands={...storage,create:async(path,value)=>{await storage.create(path,value);if(path.includes("/admissions/")){mutableQueue.splice(0,mutableQueue.length);returnedBatch[0].content="altered after admission";}}};
  const frozenCommands=executiveLedger(mutateCommands,digest,"fixture/mutable-command-batch");
  const frozenResult=await frozenCommands.transact("mutable-command",txRequest,safeAcquisition,clock,
    {loadCommands:async after=>{returnedBatch=command.takeCommandBatch(after,mutableQueue.filter(e=>e.sequence>after),classifyCommandPlan);return returnedBatch;},prepareMemory:prepareExtended});
  assert(frozenResult.state.commandCursor===2&&frozenResult.event.commandBatch.length===2,"command source mutation after admission cannot change frozen batch");
  assert((await frozenCommands.transaction("mutable-command")).receipt.eventDigest===frozenResult.event.digest,"frozen command mutation retains recoverable receipt");




}

{
  const {createHash,generateKeyPairSync,sign} = await import("node:crypto");
  const histSrc = fs.readFileSync(path.join(root,"src/lib/historical-memory.ts"),"utf8");
  const histJs = ts.transpileModule(histSrc,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
  const histUrl = "data:text/javascript;base64,"+Buffer.from(histJs).toString("base64");
  const {signingMessage,qualifyObservation,assessEvidence} = await loadProduction("src/lib/epistemic-integrity.ts",c=>c.replace('from "./historical-memory"','from '+JSON.stringify(histUrl)));
  const target={rootDigest:"a".repeat(64),investigationDigest:"b".repeat(64),beliefId:"b1",predictionId:"p1",openedAt:"2026-01-01T00:00:00.000Z",now:"2026-01-03T00:00:00.000Z"};
  const keys=[generateKeyPairSync("ed25519"),generateKeyPairSync("ed25519")];
  const authority=keys.map((kp,i)=>({sourceId:"source"+i,keyId:"key"+i,independenceGroup:"group"+i,publicKeyPem:kp.publicKey.export({type:"spki",format:"pem"}),validFrom:target.openedAt,validUntil:target.now,revoked:false}));
  const make=(i,artifact,relation="supports",override={})=>{
    const u={schema:"brain-observation-v1",rootDigest:target.rootDigest,investigationDigest:target.investigationDigest,beliefId:target.beliefId,predictionId:target.predictionId,sourceId:authority[i].sourceId,keyId:authority[i].keyId,observedAt:"2026-01-02T00:00:00.000Z",artifactSha256:createHash("sha256").update(artifact).digest("hex"),claim:"attributed test observation",relation,...override};
    return {...u,signature:sign(null,signingMessage(u),keys[i].privateKey).toString("base64url")};
  };
  const bytes=Buffer.from("first source record"), other=Buffer.from("second source record");
  const one=make(0,bytes),two=make(1,other);
  const q=(o,b,registry=authority)=>qualifyObservation(o,b,registry,target);
  const first=q(one,bytes),second=q(two,other);
  assert(first.status==="attributed" && first.truth==="not_established","signature establishes attribution, never truth");
  assert(q({...one,claim:"changed"},bytes).status==="quarantined","tampered signed claim quarantined");
  assert(q(one,other).status==="quarantined","artifact substitution quarantined");
  assert(q(make(0,bytes,"supports",{investigationDigest:"c".repeat(64)}),bytes).status==="quarantined","cross-investigation replay blocked");
  assert(q(make(0,bytes,"supports",{observedAt:"2026-01-04T00:00:00.000Z"}),bytes).status==="quarantined","future observation quarantined");
  assert(q(one,bytes,[]).status==="quarantined","unregistered source rejected");
  assert(q(one,bytes,[{...authority[0],revoked:true}]).status==="quarantined","revoked source rejected");
  assert(q(one,bytes,[{...authority[0],revoked:undefined}]).status==="quarantined","missing revocation status fails closed");
  assert(q(one,bytes,[{...authority[0],independenceGroup:7}]).status==="quarantined","numeric independence group rejected");
  assert(assessEvidence([{...first},{...second}],target).status==="no_attributed_evidence","caller-constructed qualification cannot manufacture corroboration");
  assert(Object.isFrozen(first)&&Object.isFrozen(first.observation),"authenticated results and observations are immutable");
  assert(assessEvidence([first,first],target).status==="insufficient_independence","duplicate evidence cannot establish corroboration");
  assert(assessEvidence([first,q(make(1,bytes),bytes)],target).status==="insufficient_independence","copies of an artifact cannot create independence");
  assert(assessEvidence([first,second],target).status==="qualified_for_review","two distinct source groups qualify for review only");
  assert(assessEvidence([first,q(make(1,other,"contradicts"),other)],target).status==="conflicting_evidence","conflicting reports remain unresolved");
  assert(!assessEvidence([first,second],target).automaticBeliefRevision && !assessEvidence([first,second],target).automaticPredictionResolution,"no automatic unsupported knowledge mutation");
  assert(assessEvidence([first,second],{...target,beliefId:"different"}).status==="no_attributed_evidence","cross-target evidence excluded");
  const moduleUrl=(relative,rewrite)=>"data:text/javascript;base64,"+Buffer.from(rewrite(ts.transpileModule(fs.readFileSync(path.join(root,relative),"utf8"),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText)).toString("base64");
  const cognitiveUrl=moduleUrl("src/lib/cognitive-continuation.ts",c=>c.replace('from "./historical-memory"','from '+JSON.stringify(histUrl)));
  const evidenceUrl=moduleUrl("src/lib/epistemic-integrity.ts",c=>c.replace('from "./historical-memory"','from '+JSON.stringify(histUrl)));
  const {emptyJournal,nextCycle}=await import(cognitiveUrl);
  const {evaluateInvestigationEvidence}=await loadProduction("src/lib/investigation-evidence.ts",c=>c.replace('from "./cognitive-continuation"','from '+JSON.stringify(cognitiveUrl)).replace('from "./epistemic-integrity"','from '+JSON.stringify(evidenceUrl)));
  const historicalRoot={version:"fixture",ticks:48,processed:48,identityDigest:"original",phase:"wake",focus:null,goals:[],goalLock:null,lastDelta:"original",lastCycle:null,selfPhase:"observing",sleepPressure:0,stress:0,wm:[],beliefs:[{id:"b1",statement:"test hypothesis",confidence:0.5,state:"hypothesis",evidence_ids:[]}],evidence:[],predictions:[{id:"p1",belief_id:"b1",status:"open"}],outcomes:[],signals:[],contradictions:[],curiosity:[],learning:[],edges:[]};
  const journal=emptyJournal(historicalRoot,target.rootDigest);
  const cycle=nextCycle(historicalRoot,journal,target.openedAt);
  journal.cycles.push(cycle);
  const bound=make(0,bytes,"supports",{investigationDigest:cycle.digest});
  const before=JSON.stringify(historicalRoot);
  const evaluated=evaluateInvestigationEvidence(historicalRoot,target.rootDigest,journal,cycle.digest,[{observation:bound,artifact:bytes}],authority,target.now);
  assert(evaluated.results[0].status==="attributed","actual verified investigation accepts correctly bound evidence");
  let invalidJournal=false;
  try{evaluateInvestigationEvidence(historicalRoot,target.rootDigest,{...journal,cycles:[{...cycle,tick:999}]},cycle.digest,[],authority,target.now)}catch{invalidJournal=true}
  assert(invalidJournal,"tampered investigation cannot receive evidence");
  assert(JSON.stringify(historicalRoot)===before,"evidence qualification leaves original cognitive state untouched");

}

{
  const moduleUrl=(relative,rewrite)=>"data:text/javascript;base64,"+Buffer.from(rewrite(ts.transpileModule(fs.readFileSync(path.join(root,relative),"utf8"),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText)).toString("base64");
  const histUrl=moduleUrl("src/lib/historical-memory.ts",c=>c);
  const cognitiveUrl=moduleUrl("src/lib/cognitive-continuation.ts",c=>c.replace('from "./historical-memory"','from '+JSON.stringify(histUrl)));
  const evidenceUrl=moduleUrl("src/lib/epistemic-integrity.ts",c=>c.replace('from "./historical-memory"','from '+JSON.stringify(histUrl)));
  const {emptyJournal,nextCycle}=await import(cognitiveUrl);
  const {validateEndpoint,publicIpv4,validateRegistry,acquireForInvestigation}=await loadProduction("src/lib/autonomous-acquisition.ts",c=>c.replace('from "./cognitive-continuation"','from '+JSON.stringify(cognitiveUrl)).replace('from "./epistemic-integrity"','from '+JSON.stringify(evidenceUrl)));
  for(const raw of ["http://www.example.org","https://127.0.0.1","https://[::1]","https://user@www.example.org","https://www.example.org:444","https://www.example.org/?secret=1","https://intranet.local","https://www.example.org/#fragment"]){
    let rejected=false;try{validateEndpoint(raw)}catch{rejected=true}
    assert(rejected,"reject unsafe acquisition endpoint "+raw);
  }
  for(const ip of ["127.0.0.1","10.0.0.1","169.254.169.254","192.168.1.1","172.16.0.1","100.64.0.1","198.18.0.1","203.0.113.1","224.0.0.1"])assert(!publicIpv4(ip),"reject non-public address "+ip);
  assert(publicIpv4("8.8.8.8"),"public IPv4 accepted");
  const rootState={version:"fixture",ticks:48,processed:48,identityDigest:"original",phase:"wake",focus:null,goals:[],goalLock:null,lastDelta:"original",lastCycle:null,selfPhase:"observing",sleepPressure:0,stress:0,wm:[],beliefs:[{id:"b1",statement:"investigation",confidence:0.4,state:"hypothesis",evidence_ids:[]}],evidence:[],predictions:[],outcomes:[],signals:[],contradictions:[],curiosity:[],learning:[],edges:[]};
  const rootDigest="a".repeat(64),openedAt="2026-01-01T00:00:00.000Z",now="2026-01-02T00:00:00.000Z";
  const journal=emptyJournal(rootState,rootDigest);const cycle=nextCycle(rootState,journal,openedAt);journal.cycles.push(cycle);
  const registry={sources:[{sourceId:"source1",endpoint:"https://www.example.org/report",mode:"public_document"},{sourceId:"source2",endpoint:"https://www.example.net/report",mode:"public_document"}],authorities:[]};
  const requests=[];
  const original=JSON.stringify(rootState);
  const outcomes=await acquireForInvestigation(rootState,rootDigest,journal,cycle.digest,registry,now,async endpoint=>{
    requests.push(endpoint.href);if(endpoint.hostname==="www.example.net")throw Error("offline");
    return {bytes:Buffer.from("captured document"),contentType:"text/plain"};
  });
  assert(requests.length===2&&requests.every(u=>!u.includes(rootDigest)&&!u.includes(cycle.digest)),"no private cognitive identifiers sent to sources");
  assert(outcomes[0].status==="captured_unverified"&&outcomes[0].truth==="not_established","public capture never automatically establishes truth");
  assert(outcomes[1].status==="unavailable","source outage does not discard successful capture");
  assert(JSON.stringify(rootState)===original,"acquisition never mutates historical root");
  let rejected=false;try{validateRegistry({...registry,sources:[registry.sources[0],{...registry.sources[0],sourceId:"other"}]})}catch{rejected=true}
  assert(rejected,"duplicate registered endpoint rejected");
  let networkCalls=0;rejected=false;try{await acquireForInvestigation(rootState,rootDigest,journal,"b".repeat(64),registry,now,async()=>{networkCalls++;throw Error("unexpected")})}catch{rejected=true}
  assert(rejected&&networkCalls===0,"unknown investigation cannot trigger acquisition");
  const huge=await acquireForInvestigation(rootState,rootDigest,journal,cycle.digest,{sources:[registry.sources[0]],authorities:[]},now,async()=>({bytes:new Uint8Array(262145),contentType:"text/plain"}));
  assert(huge[0].status==="unavailable","oversized response rejected");
}

{
  const {createHash,generateKeyPairSync,sign}=await import("node:crypto");
  const moduleUrl=(relative,rewrite)=>"data:text/javascript;base64,"+Buffer.from(rewrite(ts.transpileModule(fs.readFileSync(path.join(root,relative),"utf8"),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText)).toString("base64");
  const histUrl=moduleUrl("src/lib/historical-memory.ts",c=>c);
  const cognitiveUrl=moduleUrl("src/lib/cognitive-continuation.ts",c=>c.replace('from "./historical-memory"','from '+JSON.stringify(histUrl)));
  const epistemicUrl=moduleUrl("src/lib/epistemic-integrity.ts",c=>c.replace('from "./historical-memory"','from '+JSON.stringify(histUrl)));
  const investigationUrl=moduleUrl("src/lib/investigation-evidence.ts",c=>c.replace('from "./cognitive-continuation"','from '+JSON.stringify(cognitiveUrl)).replace('from "./epistemic-integrity"','from '+JSON.stringify(epistemicUrl)));
  const {historicalDigest}=await import(histUrl);
  const {emptyJournal,nextCycle}=await import(cognitiveUrl);
  const {signingMessage}=await import(epistemicUrl);
  const {evaluateInvestigationEvidence}=await import(investigationUrl);
  const {emptyLearningJournal,appendLearning,replayLearning,reviewSigningMessage}=await loadProduction("src/lib/transactional-learning.ts",c=>c.replace('from "./historical-memory"','from '+JSON.stringify(histUrl)).replace('from "./cognitive-continuation"','from '+JSON.stringify(cognitiveUrl)).replace('from "./investigation-evidence"','from '+JSON.stringify(investigationUrl)).replace('from "./epistemic-integrity"','from '+JSON.stringify(epistemicUrl)));
  const fixture={version:"fixture",ticks:48,processed:48,identityDigest:"original",phase:"wake",focus:null,goals:[],goalLock:null,lastDelta:"original",lastCycle:null,selfPhase:"observing",sleepPressure:0,stress:0,wm:[],beliefs:[{id:"b1",statement:"testable claim",confidence:0.4,state:"hypothesis",evidence_ids:[]}],evidence:[],predictions:[],outcomes:[],signals:[],contradictions:[],curiosity:[],learning:[],edges:[]};
  const rootDigest="a".repeat(64),openedAt="2026-01-01T00:00:00.000Z",observedAt="2026-01-02T00:00:00.000Z",now="2026-01-03T00:00:00.000Z";
  const continuation=emptyJournal(fixture,rootDigest);const cycle=nextCycle(fixture,continuation,openedAt);continuation.cycles.push(cycle);
  const keys=[generateKeyPairSync("ed25519"),generateKeyPairSync("ed25519"),generateKeyPairSync("ed25519")];
  const sources=keys.slice(0,2).map((kp,i)=>({sourceId:"source"+i,keyId:"key"+i,independenceGroup:"group"+i,publicKeyPem:kp.publicKey.export({type:"spki",format:"pem"}),validFrom:openedAt,validUntil:now,revoked:false}));
  const reviewers=[{keyId:"reviewer",publicKeyPem:keys[2].publicKey.export({type:"spki",format:"pem"}),validFrom:openedAt,validUntil:now,revoked:false}];
  const captures=sources.map((s,i)=>{const artifact=Buffer.from("independent test artifact "+i);const unsigned={schema:"brain-observation-v1",rootDigest,investigationDigest:cycle.digest,sourceId:s.sourceId,keyId:s.keyId,observedAt,artifactSha256:createHash("sha256").update(artifact).digest("hex"),claim:"test observation",relation:"supports",beliefId:"b1",predictionId:null};return {artifact,observation:{...unsigned,signature:sign(null,signingMessage(unsigned),keys[i].privateKey).toString("base64url")}}});
  const evaluation=evaluateInvestigationEvidence(fixture,rootDigest,continuation,cycle.digest,captures,sources,now);
  const unsigned={schema:"brain-learning-review-v1",rootDigest,investigationDigest:cycle.digest,beliefId:"b1",evidenceDigest:historicalDigest(evaluation.assessment),previousDigest:rootDigest,direction:"supports",reviewedAt:now,reviewerKeyId:"reviewer"};
  const review={...unsigned,signature:sign(null,reviewSigningMessage(unsigned),keys[2].privateKey).toString("base64url")};
  const input={review,captures};const original=JSON.stringify(fixture);const journal=emptyLearningJournal(rootDigest);
  const event=appendLearning(fixture,rootDigest,continuation,journal,input,sources,reviewers,now);
  assert(event.confidenceBefore===0.4&&event.confidenceAfter===0.42,"reviewed independent evidence causes bounded directional update");
  journal.events.push(event);
  assert(replayLearning(journal,fixture,rootDigest,continuation,[input],sources,reviewers,now).events[0].digest===event.digest,"replay recomputes reviewed transaction");
  const reject=(fn,message)=>{let rejected=false;try{fn()}catch{rejected=true}assert(rejected,message);};
  reject(()=>appendLearning(fixture,rootDigest,continuation,journal,input,sources,reviewers,now),"duplicate/stale learning review rejected");
  reject(()=>appendLearning(fixture,rootDigest,continuation,emptyLearningJournal(rootDigest),input,sources,[{...reviewers[0],revoked:undefined}],now),"missing reviewer revocation status rejected");
  reject(()=>appendLearning(fixture,rootDigest,continuation,emptyLearningJournal(rootDigest),input,sources,[reviewers[0],{...reviewers[0],revoked:true}],now),"ambiguous reviewer authority rejected");
  reject(()=>appendLearning(fixture,rootDigest,continuation,emptyLearningJournal(rootDigest),{review:{...review,direction:"contradicts"},captures},sources,reviewers,now),"tampered direction rejected");
  reject(()=>appendLearning(fixture,rootDigest,continuation,emptyLearningJournal(rootDigest),{review,captures:captures.slice(0,1)},sources,reviewers,now),"insufficient independent evidence rejected");
  reject(()=>replayLearning({...journal,events:[{...event,confidenceAfter:0.99}]},fixture,rootDigest,continuation,[input],sources,reviewers,now),"tampered derived confidence rejected");
  const revokedSources=sources.map(s=>({...s,revoked:true})), revokedReviewers=reviewers.map(r=>({...r,revoked:true}));
  const historicalEpoch={rootDigest,throughSequence:1,headDigest:event.digest,sources,reviewers};
  assert(replayLearning(journal,fixture,rootDigest,continuation,[input],revokedSources,revokedReviewers,now,[historicalEpoch]).events[0].digest===event.digest,"independently pinned authority epoch verifies pre-rotation journal");
  reject(()=>replayLearning(journal,fixture,rootDigest,continuation,[input],revokedSources,revokedReviewers,now),"unanchored revoked keys cannot verify a journal");
  reject(()=>replayLearning(journal,fixture,rootDigest,continuation,[input],revokedSources,revokedReviewers,now,[{...historicalEpoch,headDigest:"f".repeat(64)}]),"historical key authorization requires exact independent head");
  reject(()=>replayLearning(emptyLearningJournal(rootDigest),fixture,rootDigest,continuation,[],revokedSources,revokedReviewers,now,[historicalEpoch]),"historical anchor rejects truncated journal");
  reject(()=>replayLearning(journal,fixture,rootDigest,continuation,[input],revokedSources,revokedReviewers,now,[historicalEpoch,historicalEpoch]),"duplicate epoch boundary rejected");
  reject(()=>appendLearning(fixture,rootDigest,continuation,emptyLearningJournal(rootDigest),input,revokedSources,revokedReviewers,now),"historical authority cannot authorize a new append");
  assert(JSON.stringify(fixture)===original,"original cognitive checkpoint remains unchanged during learning");
}

{
  // Actual cryptographic authority history; keys are disposable fixtures only.
  const {generateKeyPairSync,sign}=await import("node:crypto");
  const histSrc=fs.readFileSync(path.join(root,"src/lib/historical-memory.ts"),"utf8");
  const histJs=ts.transpileModule(histSrc,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
  const histUrl="data:text/javascript;base64,"+Buffer.from(histJs).toString("base64");
  const {historicalDigest}=await import(histUrl);
  const {verifyAuthorityHistory,authoritySigningMessage,receiptSigningMessage,assessAuthorityReceipt}=await loadProduction("src/lib/authority-history.ts",c=>c.replace('from "./historical-memory"','from '+JSON.stringify(histUrl)));
  const gov=generateKeyPairSync("ed25519"),old=generateKeyPairSync("ed25519"),replacement=generateKeyPairSync("ed25519"),reviewer=generateKeyPairSync("ed25519");
  const pem=k=>k.publicKey.export({type:"spki",format:"pem"});
  const rootDigest="a".repeat(64),subjectDigest="b".repeat(64),events=[];
  const date=n=>`2026-01-${String(n).padStart(2,"0")}T00:00:00.000Z`;
  const head=()=>events.length?historicalDigest(events.at(-1)):rootDigest;
  const change=(change,recordedAt)=>{const unsigned={schema:"brain-authority-event-v1",rootDigest,sequence:events.length+1,previousDigest:head(),recordedAt,change};return {...unsigned,signature:sign(null,authoritySigningMessage(unsigned),gov.privateKey).toString("base64url")};};
  const grant=(keyId,k,role="source",principalId="origin")=>({kind:"grant",role,principalId,keyId,publicKeyPem:pem(k),independenceGroup:"group-a",validFrom:date(1),validUntil:date(30)});
  const trust=()=>({rootDigest,headDigest:head(),governancePublicKeyPem:pem(gov)});
  const history=()=>verifyAuthorityHistory(events,trust());
  const receipt=(keyId,k,issuedAt,authorityHead=head(),role="source",principalId="origin")=>{const unsigned={schema:"brain-authority-receipt-v1",rootDigest,authorityHead,keyId,role,principalId,subjectDigest,issuedAt};return {...unsigned,signature:sign(null,receiptSigningMessage(unsigned),k.privateKey).toString("base64url")};};
  const expected=(now,mode="replay")=>({role:"source",principalId:"origin",subjectDigest,now,mode});
  const refusal=(fn,reason)=>{try{fn();return false;}catch(e){return e.message===reason;}};
  events.push(change(grant("old",old),date(1)));
  const h1=head(),first=receipt("old",old,date(2));
  assert(assessAuthorityReceipt(first,history(),expected(date(2),"admission")).status==="attributed","current signed receipt admitted");
  events.push(change({kind:"retire",keyId:"old"},date(3)));
  events.push(change({...grant("replacement",replacement),validFrom:date(3)},date(3)));
  assert(assessAuthorityReceipt(first,history(),expected(date(4))).status==="attributed","prospective retirement preserves previously eligible replay");
  assert(assessAuthorityReceipt(first,history(),expected(date(4),"admission")).status==="rejected","retired key cannot admit new work");
  assert(assessAuthorityReceipt(receipt("old",old,date(4)),history(),expected(date(4))).status==="rejected","post-retirement signature rejected");
  assert(assessAuthorityReceipt(receipt("replacement",replacement,date(4),h1),history(),expected(date(4))).status==="rejected","receipt cannot claim head preceding grant");
  assert(assessAuthorityReceipt(receipt("replacement",replacement,date(4)),history(),expected(date(4),"admission")).status==="attributed","replacement key admitted");
  assert(refusal(()=>verifyAuthorityHistory(events.slice(0,1),trust()),"authority_head_mismatch"),"valid prefix cannot replace anchored head");
  const altered=events.map((e,i)=>i===0?{...e,change:{...e.change,principalId:"tampered"}}:e);
  assert(refusal(()=>verifyAuthorityHistory(altered,trust()),"authority_signature_invalid"),"tampered signed grant rejected");
  const duplicate=change({...grant("duplicate",replacement),validFrom:date(4)},date(4));
  assert(refusal(()=>verifyAuthorityHistory([...events,duplicate],{...trust(),headDigest:historicalDigest(duplicate)}),"authority_key_reused"),"key reuse across identities rejected");
  events.push(change({...grant("reviewer",reviewer,"reviewer","reviewer-id"),validFrom:date(4)},date(4)));
  assert(assessAuthorityReceipt(receipt("reviewer",reviewer,date(4),head(),"reviewer","reviewer-id"),history(),expected(date(4))).status==="rejected","reviewer cannot impersonate source");
  assert(assessAuthorityReceipt(first,history(),{...expected(date(4)),subjectDigest:"c".repeat(64)}).status==="rejected","subject substitution rejected");
  events.push(change({kind:"compromise",keyId:"old",affectedFrom:date(2)},date(5)));
  assert(assessAuthorityReceipt(first,history(),expected(date(5))).status==="reappraisal_required","retroactive compromise explicitly flags historical record");
  assert(assessAuthorityReceipt(receipt("replacement",replacement,date(5)),history(),expected(date(6),"admission")).status==="rejected","stale admission refused");
  const fresh=receipt("replacement",replacement,date(5));
  assert(assessAuthorityReceipt({...fresh,signature:first.signature},history(),expected(date(5))).status==="rejected","receipt signature substitution rejected");
  assert(assessAuthorityReceipt(fresh,history(),expected(date(30),"admission")).status==="rejected","expired key rejected for admission");
  assert(assessAuthorityReceipt(fresh,history(),expected(date(30))).status==="attributed","expiry does not delete historic attribution");
}

{
  const {generateKeyPairSync,sign}=await import("node:crypto");
  const urls={};
  const moduleUrl=(name,dependencies=[])=>{
    const src=fs.readFileSync(path.join(root,"src/lib",name+".ts"),"utf8");
    let js=ts.transpileModule(src,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
    for(const d of dependencies)js=js.replace('from "./'+d+'"','from '+JSON.stringify(urls[d]));
    return urls[name]="data:text/javascript;base64,"+Buffer.from(js).toString("base64");
  };
  const {historicalDigest}=await import(moduleUrl("historical-memory"));
  const {emptyJournal,nextCycle}=await import(moduleUrl("cognitive-continuation",["historical-memory"]));
  moduleUrl("investigation-lifecycle",["historical-memory","cognitive-continuation"]);
  const {authoritySigningMessage,receiptSigningMessage}=await import(moduleUrl("authority-history",["historical-memory"]));
  const {emptyIntegratedInvestigations,replayIntegratedInvestigations,appendIntegratedInvestigation,evidenceSubject,reviewSubject,witnessMessage}=await import(moduleUrl("integrated-investigations",["historical-memory","authority-history","investigation-lifecycle"]));
  const rootState={version:"fixture",ticks:48,processed:48,identityDigest:"original",phase:"wake",focus:null,goals:[],goalLock:null,lastDelta:"original",lastCycle:null,selfPhase:"observing",sleepPressure:0,stress:0,wm:[],beliefs:[{id:"b1",statement:"test hypothesis",confidence:0.5,state:"hypothesis",evidence_ids:[]}],evidence:[],predictions:[{id:"p1",belief_id:"b1",status:"open"}],outcomes:[],signals:[],contradictions:[],curiosity:[],learning:[],edges:[]};
  const rootDigest=historicalDigest(rootState),before=JSON.stringify(rootState);
  const legacy=emptyJournal(rootState,rootDigest);legacy.cycles.push(nextCycle(rootState,legacy,"2026-01-01T00:00:00.000Z"));
  const gov=generateKeyPairSync("ed25519"),witness=generateKeyPairSync("ed25519"),s1=generateKeyPairSync("ed25519"),s2=generateKeyPairSync("ed25519"),rv=generateKeyPairSync("ed25519");
  const pem=k=>k.publicKey.export({type:"spki",format:"pem"});
  const sig=(msg,k)=>sign(null,msg,k.privateKey).toString("base64url");
  const t0="2026-01-01T00:00:00.000Z",t1="2026-01-02T00:00:00.000Z",t2="2026-01-02T00:01:00.000Z",t3="2026-01-03T00:00:00.000Z";
  const authority=[];
  const head=()=>authority.length?historicalDigest(authority.at(-1)):rootDigest;
  const change=(change,recordedAt=t0)=>{
    const u={schema:"brain-authority-event-v1",rootDigest,sequence:authority.length+1,previousDigest:head(),recordedAt,change};
    authority.push({...u,signature:sig(authoritySigningMessage(u),gov)});
  };
  for(const [principalId,k,role] of [["s1",s1,"source"],["s2",s2,"source"],["rv",rv,"reviewer"]])change({kind:"grant",principalId,role,keyId:principalId,publicKeyPem:pem(k),independenceGroup:principalId,validFrom:t0,validUntil:"2026-02-01T00:00:00.000Z"});
  const trust=now=>({authority:{rootDigest,headDigest:head(),governancePublicKeyPem:pem(gov)},witnessPublicKeyPem:pem(witness),now});
  let env=emptyIntegratedInvestigations(rootState,rootDigest,legacy);
  const replay=(now=t2,value=env)=>replayIntegratedInvestigations(value,rootState,rootDigest,legacy,authority,trust(now));
  const task=replay(t1).tasks.find(t=>t.kind==="evidence_review");
  const open={taskId:task.id,kind:"open",at:t1,requestDigest:historicalDigest("open"),receiptDigest:null};
  env=appendIntegratedInvestigation(env,rootState,rootDigest,legacy,authority,trust(t1),open,null);
  const task2=replay(t1).tasks.find(t=>t.id===task.id);
  const action={taskId:task.id,kind:"record_review",at:t2,requestDigest:historicalDigest("review")};
  const receipt=(principalId,k,role,subjectDigest,issuedAt=t2)=>{
    const u={schema:"brain-authority-receipt-v1",rootDigest,authorityHead:head(),keyId:principalId,role,principalId,subjectDigest,issuedAt};
    return {...u,signature:sig(receiptSigningMessage(u),k)};
  };
  const capture=(id,k,artifactDigest,relation)=>({artifactDigest,relation,receipt:receipt(id,k,"source",evidenceSubject(rootDigest,task2,artifactDigest,relation))});
  const e1=capture("s1",s1,historicalDigest("artifact1"),"supports"),e2=capture("s2",s2,historicalDigest("artifact2"),"supports");
  const signedBundle=(body,reviewKey=rv,witnessKey=witness)=>{
    const reviewer=receipt("rv",reviewKey,"reviewer",reviewSubject(rootDigest,body));
    const b={...body,reviewer};
    return {...b,witness:{observedAt:body.action.at,signature:sig(witnessMessage(rootDigest,b,body.action.at),witnessKey)}};
  };
  const body={schema:"brain-investigation-review-v1",action,investigationId:task2.investigationId,priorReviewDigest:null,evidence:[e1,e2],disposition:"supports",reasonDigest:historicalDigest("reason")};
  const bundle=signedBundle(body);
  const submit=(b,now=t2,a=action)=>appendIntegratedInvestigation(env,rootState,rootDigest,legacy,authority,trust(now),{...a,receiptDigest:historicalDigest(b)},b);
  const refuses=fn=>{try{fn();return false;}catch{return true;}};
  assert(refuses(()=>submit(signedBundle({...body,evidence:[e1,e1]}))),"integrated duplicate evidence refused");
  assert(refuses(()=>submit(signedBundle({...body,evidence:[e1,capture("s2",s2,e1.artifactDigest,"supports")]}))),"integrated copied artifact refused");
  assert(refuses(()=>submit(signedBundle({...body,evidence:[e1,capture("s2",s2,historicalDigest("different"),"contradicts")]}))),"integrated conflicting evidence cannot support definitive direction");
  assert(refuses(()=>submit(signedBundle({...body,investigationId:historicalDigest("wrong task")}))),"integrated cross-round replay refused");
  assert(refuses(()=>submit(signedBundle(body,rv,s1))),"integrated invalid independent witness refused");
  assert(refuses(()=>submit(bundle,t3)),"integrated admission clock mismatch refused");
  assert(refuses(()=>submit({...bundle,reasonDigest:historicalDigest("tampered")})),"integrated reviewer/witness tampering refused");
  env=submit(bundle);
  const verified=replay();
  assert(verified.tasks.find(t=>t.id===task.id).status==="review_recorded"&&verified.truth==="not_established","integrated actual signed review records without claiming truth");
  assert(verified.reappraisal.length===0&&env.bundles.length===1,"integrated review atomically represented by journal plus bundle");
  assert(refuses(()=>replay(t2,{...env,bundles:[]})),"integrated missing receipt refused");
  assert(refuses(()=>replay(t2,{...env,bundles:[bundle,bundle]})),"integrated duplicate bundle refused");
  // Durable publication tests execute actual lifecycle/authority/ledger modules.
  const {durableInvestigations}=await import(moduleUrl("durable-investigations",["historical-memory","integrated-investigations"]));
  const objects=new Map();let version=0,loseAck=false,failPublish=false;
  const storage={
    async read(path){const x=objects.get(path);return x?structuredClone(x):null;},
    async create(path,value){if(objects.has(path))throw Error("exists");objects.set(path,{value:structuredClone(value),etag:String(++version)});},
    async publish(path,value,etag){if(failPublish)throw Error("pre-commit failure");
      if((objects.get(path)?.etag??null)!==etag)throw Error("CAS conflict");
      objects.set(path,{value:structuredClone(value),etag:String(++version)});
      if(loseAck){loseAck=false;throw Error("ack lost");}}
  };
  const ledger=durableInvestigations(storage,rootState,rootDigest,legacy);
  const initialAnchor={sequence:0,digest:legacy.cycles.at(-1).digest};
  const first=await ledger.submit(authority,trust(t1),initialAnchor,open,null);
  assert(first.status==="committed"&&first.head.sequence===1,"durable first action committed");
  const anchor1={sequence:1,digest:first.event.digest};
  const headPath=[...objects.keys()].find(p=>p.endsWith("/head.json"));
  const firstHead=structuredClone(objects.get(headPath));
  const reviewAction={...action,receiptDigest:historicalDigest(bundle)};
  failPublish=true;
  let refused=false;
  try{await ledger.submit(authority,trust(t2),anchor1,reviewAction,bundle);}catch{refused=true;}
  assert(refused&&(await ledger.read(authority,trust(t2),anchor1)).head.sequence===1,"orphan version is not a committed review");
  failPublish=false;loseAck=true;
  const second=await ledger.submit(authority,trust(t2),anchor1,reviewAction,bundle);
  assert(second.status==="committed_reconciled"&&second.head.sequence===2,"lost publication acknowledgment reconciled");
  const anchor2={sequence:2,digest:second.event.digest};
  const restarted=durableInvestigations(storage,rootState,rootDigest,legacy);
  assert((await restarted.read(authority,trust(t2),anchor2)).head.sequence===2,"restart recovers verified history");
  const retry=await restarted.submit(authority,trust(t2),anchor2,reviewAction,bundle);
  assert(retry.status==="already_committed"&&retry.event.digest===second.event.digest,"identical request retry is idempotent");
  refused=false;
  try{await restarted.submit(authority,trust(t2),anchor2,{...reviewAction,at:t1},bundle);}catch{refused=true;}
  assert(refused,"reused request with different action refused");
  const secondHead=structuredClone(objects.get(headPath));
  objects.set(headPath,firstHead);refused=false;
  try{await restarted.read(authority,trust(t2),anchor2);}catch{refused=true;}
  assert(refused,"valid older head rejected against independent anchor");
  objects.delete(headPath);refused=false;
  try{await restarted.read(authority,trust(t2),anchor2);}catch{refused=true;}
  assert(refused,"deleted head cannot restart anchored history");
  objects.set(headPath,secondHead);
  const latestPath=[...objects.keys()].find(p=>p.endsWith("/"+second.head.versionDigest+".json"));
  const latest=structuredClone(objects.get(latestPath));objects.delete(latestPath);refused=false;
  try{await restarted.read(authority,trust(t2),anchor2);}catch{refused=true;}
  assert(refused,"missing immutable version refused");
  objects.set(latestPath,latest);
  const corrupt=structuredClone(latest);corrupt.value.journal.events[0].sequence=99;objects.set(latestPath,corrupt);refused=false;
  try{await restarted.read(authority,trust(t2),anchor2);}catch{refused=true;}
  assert(refused,"tampered immutable version refused");
  objects.set(latestPath,latest);
  refused=false;
  try{await restarted.read(authority,trust(t2),{sequence:2,digest:"f".repeat(64)});}catch{refused=true;}
  assert(refused,"divergent independent anchor refused");
  // Two independently constructed writers race at the same initial pointer.
  const raceObjects=new Map();let raceVersion=0,arrivals=0,release;
  const gate=new Promise(resolve=>{release=resolve;});
  const raceStorage={
    async read(path){const x=raceObjects.get(path);return x?structuredClone(x):null;},
    async create(path,value){if(raceObjects.has(path))throw Error("exists");raceObjects.set(path,{value:structuredClone(value),etag:String(++raceVersion)});},
    async publish(path,value,etag){arrivals++;if(arrivals===2)release();await gate;
      if((raceObjects.get(path)?.etag??null)!==etag)throw Error("CAS conflict");
      raceObjects.set(path,{value:structuredClone(value),etag:String(++raceVersion)});}
  };
  const writer1=durableInvestigations(raceStorage,rootState,rootDigest,legacy);
  const writer2=durableInvestigations(raceStorage,rootState,rootDigest,legacy);
  const races=await Promise.allSettled([writer1.submit(authority,trust(t1),initialAnchor,open,null),
    writer2.submit(authority,trust(t1),initialAnchor,{...open,requestDigest:historicalDigest("competing request")},null)]);
  assert(races.filter(x=>x.status==="fulfilled").length===1&&races.filter(x=>x.status==="rejected").length===1&&
    (await writer1.read(authority,trust(t1),initialAnchor)).head.sequence===1,"competing CAS writers publish exactly one action");
  const {segmentedInvestigations}=await import(moduleUrl("segmented-investigations",["historical-memory","integrated-investigations","durable-investigations"]));
  const segmented=segmentedInvestigations(storage,rootState,rootDigest,legacy);
  const legacyBefore=(await segmented.read(authority,trust(t2),anchor2)).envelope;
  assert((await segmented.read(authority,trust(t2),anchor2)).format==="legacy","segmented reader recognizes previous verified format");
  refused=false;
  try{await segmented.submit(authority,trust(t2),anchor2,reviewAction,bundle);}catch{refused=true;}
  assert(refused,"segmented writer requires explicit legacy migration");
  failPublish=true;refused=false;
  try{await segmented.migrate(authority,trust(t2),anchor2);}catch{refused=true;}
  assert(refused&&(await ledger.read(authority,trust(t2),anchor2)).head.sequence===2,"failed migration leaves authoritative old head intact");
  failPublish=false;loseAck=true;
  const migrated=await segmented.migrate(authority,trust(t2),anchor2);
  const afterMigration=await segmented.read(authority,trust(t2),anchor2);
  assert(migrated.status==="migrated"&&afterMigration.format==="segmented"&&historicalDigest(afterMigration.envelope)===historicalDigest(legacyBefore),"migration recovers lost acknowledgment and preserves complete envelope");
  assert(objects.has(latestPath),"migration preserves old immutable version");
  refused=false;
  try{await ledger.read(authority,trust(t2),anchor2);}catch{refused=true;}
  assert(refused,"legacy writer fails closed against segmented head");
  assert((await segmented.submit(authority,trust(t2),anchor2,reviewAction,bundle)).status==="already_committed","migration preserves request idempotency");
  const largeRoot={...rootState,beliefs:Array.from({length:33},(_,i)=>({id:"b"+i,statement:"fixture "+i,confidence:0.5,state:"hypothesis",evidence_ids:[]})),predictions:[]};
  const largeDigest=historicalDigest(largeRoot),largeLegacy=emptyJournal(largeRoot,largeDigest);
  const largeTrust={authority:{rootDigest:largeDigest,headDigest:largeDigest,governancePublicKeyPem:pem(gov)},witnessPublicKeyPem:pem(witness),now:t1};
  const largeObjects=new Map();let largeVersion=0,creates=0;
  const largeStorage={
    async read(path){const x=largeObjects.get(path);return x?structuredClone(x):null;},
    async create(path,value){if(largeObjects.has(path))throw Error("exists");creates++;largeObjects.set(path,{value:structuredClone(value),etag:String(++largeVersion)});},
    async publish(path,value,etag){if((largeObjects.get(path)?.etag??null)!==etag)throw Error("CAS conflict");largeObjects.set(path,{value:structuredClone(value),etag:String(++largeVersion)});}
  };
  const large=segmentedInvestigations(largeStorage,largeRoot,largeDigest,largeLegacy);
  let largeAnchor={sequence:0,digest:largeDigest};
  const largeSeed=await large.read([],largeTrust,largeAnchor);
  const tasks=replayIntegratedInvestigations(largeSeed.envelope,largeRoot,largeDigest,largeLegacy,[],largeTrust).tasks;
  for(const task of tasks){
    const a={taskId:task.id,kind:"open",at:t1,requestDigest:historicalDigest(task.id),receiptDigest:null};
    const result=await large.submit([],largeTrust,largeAnchor,a,null);
    largeAnchor={sequence:result.head.sequence,digest:result.event.digest};
  }
  const restored=await segmentedInvestigations(largeStorage,largeRoot,largeDigest,largeLegacy).read([],largeTrust,largeAnchor);
  assert(restored.head.sequence===33&&restored.envelope.journal.events.length===33&&restored.tail.items.length===1,"segmented rollover reconstructs 33 events across three pages");
  assert(creates===33&&[...largeObjects.values()].filter(x=>x.value.schema==="brain-investigation-segment-v1").every(x=>x.value.items.length<=16),"each append creates only one bounded segment version");
  const predecessor=[...largeObjects.entries()].find(([p])=>p.endsWith("/"+restored.tail.previousDigest+".json"));
  largeObjects.delete(predecessor[0]);refused=false;
  try{await large.read([],largeTrust,largeAnchor);}catch{refused=true;}
  assert(refused,"missing sealed predecessor prevents silent truncation");
  largeObjects.set(predecessor[0],predecessor[1]);
  const oldHeadPath=[...largeObjects.keys()].find(p=>p.endsWith("/head.json"));
  const originalHead=structuredClone(largeObjects.get(oldHeadPath));largeObjects.delete(oldHeadPath);refused=false;
  try{await large.read([],largeTrust,largeAnchor);}catch{refused=true;}
  assert(refused,"anchored segmented history cannot bootstrap after head deletion");
  largeObjects.set(oldHeadPath,originalHead);
  // Actual integrated executive -> artifact -> segment -> independent checkpoint -> learning replay.
  const {createHash}=await import("node:crypto");
  const {anchoredCognitiveExecution,checkpointSigningMessage,resolveAnchoredClaim}=await import(moduleUrl("anchored-cognitive-execution",["historical-memory","authority-history","segmented-investigations","integrated-investigations"]));
  // The production acquisition seam must narrow unknown archived data without
  // fabricating claims or sending a different belief's text to the provider.
  const claim={id:"target",statement:"  Original claim text  "};
  const archivedClaims=[null,17,[],{id:"other",statement:"Different claim"},claim];
  const claimBefore=JSON.stringify(archivedClaims);
  assert(resolveAnchoredClaim(archivedClaims,"target")===claim.statement,"anchored acquisition preserves exact historical claim text");
  assert(JSON.stringify(archivedClaims)===claimBefore,"claim resolution never mutates historical records");
  assert(refuses(()=>resolveAnchoredClaim(archivedClaims,"absent")),"missing historical claim cannot be acquired");
  assert(refuses(()=>resolveAnchoredClaim([{id:"target",statement:"   "}],"target")),"empty claim cannot be acquired");
  assert(refuses(()=>resolveAnchoredClaim([{id:"target",statement:{text:"forged"}}],"target")),"malformed claim cannot be acquired");
  assert(refuses(()=>resolveAnchoredClaim([claim,{id:"target",statement:"different"}],"target")),"ambiguous historical identity cannot be acquired");
  assert(refuses(()=>resolveAnchoredClaim([claim,{id:"target"}],"target")),"malformed duplicate historical ID cannot be bypassed");
  const checkpointKey=generateKeyPairSync("ed25519"),cpObjects=new Map(),artifactObjects=new Map();
  let cpVersion=0,cpClock=t1,denyAdvance=false;
  const cpStorage={
    async read(path){const x=cpObjects.get(path);return x?structuredClone(x):null;},
    async create(path,value){if(cpObjects.has(path))throw Error("exists");cpObjects.set(path,{value:structuredClone(value),etag:String(++cpVersion)});},
    async publish(path,value,etag){if((cpObjects.get(path)?.etag??null)!==etag)throw Error("CAS conflict");cpObjects.set(path,{value:structuredClone(value),etag:String(++cpVersion)});}
  };
  const artifactPort={
    async create(digest,bytes){if(artifactObjects.has(digest))throw Error("exists");artifactObjects.set(digest,Uint8Array.from(bytes));},
    async read(digest){const bytes=artifactObjects.get(digest);return bytes?Uint8Array.from(bytes):null;}
  };
  const makeCheckpoint=(sequence,digest)=>{
    const u={schema:"brain-cognitive-checkpoint-v1",rootDigest,legacyHead:initialAnchor.digest,sequence,digest,observedAt:cpClock};
    return {...u,signature:sig(checkpointSigningMessage(u),checkpointKey)};
  };
  let signedCheckpoint=makeCheckpoint(0,initialAnchor.digest);
  const checkpointPort={
    async read(){return structuredClone(signedCheckpoint);},
    async advance(expected,candidate){
      if(denyAdvance)throw Error("independent checkpoint service unavailable");
      if(historicalDigest(expected)!==historicalDigest(signedCheckpoint)||candidate.sequence<=expected.sequence)throw Error("checkpoint CAS");
      signedCheckpoint=makeCheckpoint(candidate.sequence,candidate.digest);
    }
  };
  const makeExecutive=()=>anchoredCognitiveExecution(cpStorage,artifactPort,checkpointPort,pem(checkpointKey),rootState,rootDigest,legacy,initialAnchor.digest,()=>cpClock);
  const executive=makeExecutive();
  const opened=await executive.run(authority,trust(t1),async selected=>{
    assert(selected.id===task.id,"anchored executive selects actual queued historical task");
    return {action:open,bundle:null,artifacts:[]};
  },task.id);
  assert(opened.status==="anchored"&&signedCheckpoint.sequence===1,"executive open committed and independently signed");
  const raw1=Buffer.from("independent source artifact one"),raw2=Buffer.from("independent source artifact two");
  const d1=createHash("sha256").update(raw1).digest("hex"),d2=createHash("sha256").update(raw2).digest("hex");
  const actualBundle=signedBundle({...body,evidence:[capture("s1",s1,d1,"supports"),capture("s2",s2,d2,"supports")]});
  const actualAction={...action,receiptDigest:historicalDigest(actualBundle)};
  const artifacts=[{digest:d1,bytes:raw1},{digest:d2,bytes:raw2}];
  cpClock=t2;refused=false;
  try{await executive.execute(authority,trust(t2),actualAction,actualBundle,[{digest:d1,bytes:raw2},artifacts[1]]);}catch{refused=true;}
  assert(refused&&artifactObjects.size===0,"invalid actual artifact bytes rejected before writes");
  denyAdvance=true;
  const pending=await executive.run(authority,trust(t2),async()=>({action:actualAction,bundle:actualBundle,artifacts}),task.id);
  assert(pending.status==="committed_checkpoint_pending"&&pending.learning.length===0,"committed review not exposed as learning before checkpoint");
  const pendingState=await makeExecutive().state(authority,trust(t2));
  assert(pendingState.checkpointPending&&pendingState.learning[0].status==="awaiting_checkpoint"&&signedCheckpoint.sequence===1,"restart sees unanchored commit explicitly");
  refused=false;
  try{await executive.select(authority,trust(t2));}catch{refused=true;}
  assert(refused,"pending checkpoint blocks next cognitive execution");
  denyAdvance=false;
  const learned=await makeExecutive().advance(authority,trust(t2));
  assert(learned.learning[0].status==="reviewed_evidence"&&learned.beliefAssessments[0].status==="supported_by_review"&&signedCheckpoint.sequence===2,"checkpoint reconciliation publishes deterministic qualitative learning");
  assert(learned.beliefAssessments[0].calibratedConfidence===null&&JSON.stringify(rootState)===before,"learning preserves historical confidence and memory");
  const priorArtifact=artifactObjects.get(d1);artifactObjects.delete(d1);
  assert((await makeExecutive().state(authority,trust(t2))).beliefAssessments[0].status==="artifact_unavailable","missing actual artifact suppresses active assessment");
  artifactObjects.set(d1,priorArtifact);
  const cpSaved=signedCheckpoint;signedCheckpoint={...cpSaved,digest:"f".repeat(64)};refused=false;
  try{await makeExecutive().state(authority,trust(t2));}catch{refused=true;}
  assert(refused,"tampered independent checkpoint refused");signedCheckpoint=cpSaved;
  refused=false;
  cpClock=t3;try{await makeExecutive().state(authority,trust(t3));}catch{refused=true;}
  assert(refused,"stale checkpoint refuses execution");cpClock=t2;
  const cpHeadPath=[...cpObjects.keys()].find(p=>p.endsWith("/head.json")),cpHead=cpObjects.get(cpHeadPath);
  cpObjects.delete(cpHeadPath);refused=false;
  try{await makeExecutive().state(authority,trust(t2));}catch{refused=true;}
  assert(refused,"independently anchored memory cannot reset on head deletion");
  cpObjects.set(cpHeadPath,cpHead);
  const retried=await makeExecutive().execute(authority,trust(t2),actualAction,actualBundle,artifacts);
  assert(retried.status==="anchored"&&retried.committed.status==="already_committed"&&retried.learning.length===1,"anchored execution retries without duplicate learning");
  // Service-side signer independently replays from its separately retained CAS pointer.
  const {independentCheckpointService}=await import(moduleUrl("independent-checkpoint-service",["historical-memory","segmented-investigations","authority-history","anchored-cognitive-execution"]));
  let serviceAnchor={sequence:1,digest:opened.committed.event.digest};
  const repo={async read(){return serviceAnchor?{...serviceAnchor}:null;},
    async compareAndSet(expected,next){if(historicalDigest(expected)!==historicalDigest(serviceAnchor))return false;serviceAnchor={...next};return true;}};
  const service=independentCheckpointService({repository:repo,reader:cpStorage,captures:artifactPort,root:rootState,rootDigest,legacy,legacyHead:initialAnchor.digest,
    privateKeyPem:checkpointKey.privateKey.export({type:"pkcs8",format:"pem"}),loadAuthority:async()=>({authority,trust:trust(cpClock)}),clock:()=>cpClock});
  const servicePrior=await service.read();
  refused=false;
  try{await service.advance(servicePrior,{sequence:2,digest:"f".repeat(64)});}catch{refused=true;}
  assert(refused&&serviceAnchor.sequence===1,"independent signer rejects a fabricated proposed memory head");
  artifactObjects.delete(d1);refused=false;
  try{await service.advance(servicePrior,{sequence:2,digest:retried.committed.event.digest});}catch{refused=true;}
  assert(refused&&serviceAnchor.sequence===1,"independent signer rejects publication when artifact bytes are missing");
  artifactObjects.set(d1,priorArtifact);
  await service.advance(servicePrior,{sequence:2,digest:retried.committed.event.digest});
  assert((await service.read()).sequence===2&&serviceAnchor.digest===retried.committed.event.digest,"independent service replays, verifies artifacts and advances separate CAS anchor");
  refused=false;
  try{await service.advance(servicePrior,{sequence:2,digest:retried.committed.event.digest});}catch{refused=true;}
  assert(refused,"independent signer rejects stale checkpoint CAS");
  const serviceExecutive=anchoredCognitiveExecution(cpStorage,artifactPort,service,pem(checkpointKey),rootState,rootDigest,legacy,initialAnchor.digest,()=>cpClock);
  assert((await serviceExecutive.state(authority,trust(t2))).beliefAssessments[0].status==="supported_by_review","executive consumes actual independently verified service checkpoint");
  const savedServiceAnchor=serviceAnchor;serviceAnchor=null;refused=false;
  try{await service.read();}catch{refused=true;}
  assert(refused,"missing independent repository cannot silently bootstrap");serviceAnchor=savedServiceAnchor;
  const {remoteCheckpointPort,independentCheckpointHandler}=await import(moduleUrl("checkpoint-transport"));
  const handler=independentCheckpointHandler(service,request=>request.headers.get("authorization")==="Bearer fixture-only");
  const transport=remoteCheckpointPort("https://checkpoint.invalid/anchor","fixture-only",async(url,init)=>handler(new Request(url,init)));
  assert((await transport.read()).sequence===2,"authenticated checkpoint transport reads verified signed anchor");
  const unauthorized=await handler(new Request("https://checkpoint.invalid/anchor"));
  assert(unauthorized.status===401&&unauthorized.headers.get("cache-control")==="no-store","checkpoint transport refuses unauthenticated requests");
  assert(refuses(()=>remoteCheckpointPort("http://checkpoint.invalid/anchor","fixture-only")),"checkpoint transport refuses insecure endpoint");
  const remoteExecutive=anchoredCognitiveExecution(cpStorage,artifactPort,transport,pem(checkpointKey),rootState,rootDigest,legacy,initialAnchor.digest,()=>cpClock);
  assert((await remoteExecutive.state(authority,trust(t2))).learning[0].status==="reviewed_evidence","executive consumes independently served signed checkpoint over transport");
  change({kind:"retire",keyId:"s1"},t3);
  assert(replay(t3).reappraisal.length===0,"integrated prospective retirement preserves historical replay");
  change({kind:"compromise",keyId:"s2",affectedFrom:t2},t3);
  assert(replay(t3).reappraisal.length===1,"integrated historical compromise flags reappraisal without deleting event");
  assert(JSON.stringify(rootState)===before&&legacy.cycles.length===1,"integrated original root and legacy retained");
}

const integritySrc = fs.readFileSync(path.join(root, "src/lib/integrity.ts"), "utf8");
for (const token of [
  "normalizeIdArray",
  "normalizeContradictionRecord",
  "normalizeOpportunityRecord",
  "normalizeContradictionList",
  "formatIntegrityErrors",
  'kind: "missing"',
  'kind: "malformed"',
  'kind: "rejected_element"',
]) {
  assert(integritySrc.includes(token), `integrity.ts must include ${token}`);
}

const hookSrc = fs.readFileSync(path.join(root, "src/hooks/useBrainObservatory.ts"), "utf8");
for (const token of [
  "normalizeContradictionList",
  "normalizeOpportunityList",
  "inFlightRef",
  "AbortController",
  "generationRef",
  "stale: true",
  "observationSignature",
  "integrityIssues",
]) {
  assert(hookSrc.includes(token), `useBrainObservatory must include ${token}`);
}
assert(!hookSrc.includes(" as any"), "hook must not use as any");


{
  const {continuationBlockers,projectLegacyContradiction,commandExecutionMessage}=await loadProduction("src/lib/cognitive-recovery.ts");
  const valid={BRAIN_CONTINUATION_MODE:"enabled",BRAIN_RUNTIME_MODE:"sovereign",CRON_SECRET:"configured",BLOB_READ_WRITE_TOKEN:"configured"};
  assert(continuationBlockers(valid).length===0,"valid continuation configuration");
  assert(continuationBlockers({...valid,BRAIN_API_URL:"https://unexpected.invalid"}).includes("runtime_authority_conflict"),"conflicting authority fails closed");
  assert(continuationBlockers({...valid,CRON_SECRET:""}).includes("scheduler_credential_missing"),"missing scheduler credential diagnosed");
  const known=new Set(["b1","b2"]),row={id:"c",left:"b1",right:"b2"};
  const projected=projectLegacyContradiction(row,known);
  assert(JSON.stringify(projected.belief_ids)===JSON.stringify(["b1","b2"]),"explicit historical pair recovered");
  assert(!("belief_ids" in row)&&!("supporting_evidence_ids" in projected)&&!("status" in projected),"checkpoint unmodified; missing evidence/status not invented");
  assert(projectLegacyContradiction({...row,right:"missing"},known).belief_ids===undefined,"dangling historical pair not projected");
  assert(projectLegacyContradiction({...row,belief_ids:null},known).belief_ids===null,"explicit malformed collection remains visible");
  assert(commandExecutionMessage("c",{status:"committed",latest:{commandBatch:[{id:"c"},{id:"other"}],decision:"match"}}).includes("different investigation"),"different selected command not reported as completed");
  assert(commandExecutionMessage("c",{status:"committed",latest:{commandBatch:[{id:"c"}],decision:"abstain"}}).includes("no knowledge revision"),"abstention remains explicit");
  assert(commandExecutionMessage("c",{status:"committed",latest:{commandBatch:[{id:"c"}],decision:"match"}}).includes("revision verified"),"verified selected command revision reported");
  assert(commandExecutionMessage("c",null).includes("unconfirmed"),"failed execution does not discard durable receipt");
  assert(commandExecutionMessage("c",{status:"committed",latest:{commandBatch:[{id:"c"}],decision:"match",learningResult:{kind:"confirmed_unchanged"}}}).includes("no new revision"),"corroboration never reported as a new revision");
}

{
  const compiledExperience=ts.transpileModule(fs.readFileSync(path.join(root,"src/lib/task-experience.ts"),"utf8"),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
  const {preferredStrategy,summarizeExperience}=await import("data:text/javascript;base64,"+Buffer.from(compiledExperience).toString("base64"));
  const rows=Array.from({length:10},(_,i)=>({taskId:"task-"+i,skill:"audit",strategy:i<5?"a":"b",benchmark:"v1",score:i<5?0.9:0.2,evidenceIds:["e-"+i],reviewer:"review",executor:"exec"}));
  assert(preferredStrategy(rows,"audit","v1")==="a","experience prefers supported better strategy");
  assert(preferredStrategy(rows.slice(0,4),"audit","v1")===null,"sparse evidence cannot promote");
  assert(preferredStrategy(rows,"audit","v2")===null,"benchmark isolation");
  assert(preferredStrategy(rows,"other","v1")===null,"skill isolation");
  for(const bad of [[...rows,rows[0]],[{...rows[0],reviewer:"exec"}],[{...rows[0],score:NaN}],[{...rows[0],evidenceIds:[]}]]) {
    let rejected=false;try{summarizeExperience(bad,"audit","v1")}catch{rejected=true}
    assert(rejected,"invalid experience rejected");
  }
}
if (failures.length) {
  console.error("integrity regressions failed:");
  for (const failure of failures) console.error(" -", failure);
  process.exit(1);
}
console.log("production integrity module regression cases and source contracts passed");
