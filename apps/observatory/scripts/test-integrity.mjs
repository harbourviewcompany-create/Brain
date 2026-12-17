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

if (failures.length) {
  console.error("integrity regressions failed:");
  for (const failure of failures) console.error(" -", failure);
  process.exit(1);
}
console.log("production integrity module regression cases and source contracts passed");
