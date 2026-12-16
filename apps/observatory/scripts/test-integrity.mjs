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
  const {emptyLearningJournal,appendLearning,replayLearning,reviewSigningMessage}=await loadProduction("src/lib/transactional-learning.ts",c=>c.replace('from "./historical-memory"','from '+JSON.stringify(histUrl)).replace('from "./cognitive-continuation"','from '+JSON.stringify(cognitiveUrl)).replace('from "./investigation-evidence"','from '+JSON.stringify(investigationUrl)));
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
  reject(()=>appendLearning(fixture,rootDigest,continuation,emptyLearningJournal(rootDigest),{review:{...review,direction:"contradicts"},captures},sources,reviewers,now),"tampered direction rejected");
  reject(()=>appendLearning(fixture,rootDigest,continuation,emptyLearningJournal(rootDigest),{review,captures:captures.slice(0,1)},sources,reviewers,now),"insufficient independent evidence rejected");
  reject(()=>replayLearning({...journal,events:[{...event,confidenceAfter:0.99}]},fixture,rootDigest,continuation,[input],sources,reviewers,now),"tampered derived confidence rejected");
  assert(JSON.stringify(fixture)===original,"original cognitive checkpoint remains unchanged during learning");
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
