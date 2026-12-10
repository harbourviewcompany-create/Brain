import fs from "node:fs";

const required = [
  "src/components/observatory/OperatorFoundation.tsx",
  "src/lib/operator-foundation.ts",
  "src/components/observatory/BrainObservatory.tsx",
  "src/components/observatory/BrainObservatory.module.css",
  "src/components/observatory/LivingCognitiveMachine.tsx",
  "src/components/observatory/LivingCognitiveMachine.module.css",
  "src/components/observatory/CognitiveField.tsx",
  "src/components/observatory/SystemPulse.tsx",
  "src/components/observatory/ThoughtInspector.tsx",
  "src/components/observatory/CognitionTimeline.tsx",
  "src/hooks/useBrainObservatory.ts",
  "src/lib/api.ts",
  "src/lib/living-brain.ts",
  "src/lib/observatory.ts",
  "src/types/living-brain.ts",
  "../../docs/observatory/BRAIN_OBSERVATORY.md",
  "../../docs/observatory/LIVING_COGNITIVE_MACHINE.md",
];

for (const path of required) {
  if (!fs.existsSync(path)) throw new Error(`missing observatory artifact: ${path}`);
}

const implementation = required
  .filter((path) => path.startsWith("src/") && !path.endsWith(".css"))
  .map((path) => fs.readFileSync(path, "utf8"))
  .join("\n");

if (implementation.includes("@/lib/mock") || implementation.includes("MOCK_")) {
  throw new Error("observatory implementation must not import mock data");
}
if (implementation.includes("Math.random(")) {
  throw new Error("observatory spatial state must be deterministic; Math.random is forbidden");
}
if (!implementation.includes("/api/brain")) {
  throw new Error("observatory must remain on the browser-safe same-origin BFF boundary");
}

const observatory = fs.readFileSync("src/components/observatory/BrainObservatory.tsx", "utf8");
if (!observatory.includes("LivingCognitiveMachine")) {
  throw new Error("root observatory must mount the selected living cognitive machine interface");
}
if (!observatory.includes("CognitiveField")) {
  throw new Error("existing cognitive graph inspection must remain available");
}

const apiClient = fs.readFileSync("src/lib/api.ts", "utf8");
for (const contract of [
  "submitBrainCommand",
  'request<BrainCommandReceipt>("/signals"',
  '"/evidence"',
  '"/learning-events"',
  '"/working-memory"',
]) {
  if (!apiClient.includes(contract)) throw new Error(`living Brain API contract missing: ${contract}`);
}
if (!apiClient.includes("operator_command: true") || !apiClient.includes("command_mode: mode")) {
  throw new Error("operator command history must be explicitly marked in durable signal metadata");
}

const hook = fs.readFileSync("src/hooks/useBrainObservatory.ts", "utf8");
for (const liveRead of ["listEvidence(controller.signal)", "listLearningEvents(controller.signal)", "getWorkingMemoryObservation(controller.signal)"]) {
  if (!hook.includes(liveRead)) throw new Error(`living Brain poll is missing ${liveRead}`);
}
if (!hook.includes("Promise.allSettled")) {
  throw new Error("partial read failures must not blank successful Observatory state");
}

if (!hook.includes("new AbortController()") || !hook.includes("controller.abort()") || !hook.includes("activeRead?.abort()")) {
  throw new Error("live observations must be bounded and cancel on unmount");
}
if (!observatory.includes("GraphBoundary") || !observatory.includes("Accessible cognitive graph list")) {
  throw new Error("graph visualization must have independent containment and an accessible alternative");
}

const livingProjection = fs.readFileSync("src/lib/living-brain.ts", "utf8");
if (!livingProjection.includes("lexical * 0.7 + reliability * 0.3")) {
  throw new Error("evidence retrieval projection must keep its explicit transparent scoring formula");
}
if (livingProjection.includes("MultiSystemMemory.retrieve_episodes(")) {
  throw new Error("frontend must not claim unwired production MultiSystemMemory retrieval");
}

const upstream = fs.readFileSync("src/lib/brain-upstream.ts", "utf8");
if (!upstream.includes("getVercelOidcToken") || (!upstream.includes("Authorization") && !upstream.includes("authorization"))) {
  throw new Error("Vercel OIDC BFF authentication contract is missing");
}
for (const prefix of ['"evidence"', '"working-memory"', '"learning-events"']) {
  if (!upstream.includes(prefix)) throw new Error(`BFF allowlist is missing ${prefix}`);
}
if (upstream.includes("LIVE_RAILWAY_BASE")) {
  throw new Error("Observatory BFF must not retain a Railway production fallback");
}
const authority = fs.readFileSync("src/lib/runtime-authority.ts", "utf8");
if (!upstream.includes("resolveRuntimeAuthority") || !upstream.includes("brain_runtime_unavailable")
    || !authority.includes("explicit_runtime_mode_required") || !authority.includes("fixture_production_forbidden")) {
  throw new Error("runtime authority must be explicit and fail closed");
}
if (!authority.includes("BRAIN_API_ALLOWED_HOSTS") || !authority.includes("parsed.username")
    || !authority.includes("parsed.port") || !authority.includes("allowedUpstreamHosts")) {
  throw new Error("runtime authority must reject untrusted upstreams");
}
if (!fs.existsSync("src/lib/sovereign-brain.ts")) throw new Error("historical Sovereign kernel missing");
const sov = fs.readFileSync("src/lib/sovereign-brain.ts", "utf8");
if (!sov.includes("ensureSeeded") || !sov.includes("competeForWorkspace")) {
  throw new Error("Sovereign fixture kernel must remain preserved");
}
const sovereignHttp = fs.readFileSync("src/lib/sovereign-http.ts", "utf8");
if (sovereignHttp.includes('persistSoon("endogenous.poll")') || sovereignHttp.includes('persistSoon("bootstrap.first_lap")')) {
  throw new Error("read routes must not advance or persist cognition");
}
const diagnostic = fs.readFileSync("src/app/api/brain-status/route.ts", "utf8");
if (!diagnostic.includes("proxyToBrain") || diagnostic.includes("tick(") || diagnostic.includes("await fetch(")) {
  throw new Error("diagnostics must use the governed BFF without cognition");
}

const page = fs.readFileSync("src/app/page.tsx", "utf8");
if (!page.includes("OperatorFoundation") || page.includes("BrainObservatory")) throw new Error("root route must be independent of advanced visualization");
const visualizationPage = fs.readFileSync("src/app/visualization/page.tsx", "utf8");
if (!visualizationPage.includes("BrainObservatory")) throw new Error("advanced visualization route must preserve the existing graph");
const foundation = fs.readFileSync("src/components/observatory/OperatorFoundation.tsx", "utf8");
if (/CognitiveField|LivingCognitiveMachine|useBrainObservatory|localStorage|requestAnimationFrame/.test(foundation)) throw new Error("essential UI must not depend on animation, storage or graph");

if (!fs.existsSync("src/middleware.ts")) {
  throw new Error("src/middleware.ts is missing");
}
const middleware = fs.readFileSync("src/middleware.ts", "utf8");
if (!middleware.includes("operatorAuthorizationStatus")) {
  throw new Error("middleware must enforce operator authorization");
}
if (!/matcher/.test(middleware) || !middleware.includes("_next/static")) {
  throw new Error("middleware matcher must cover app routes except static build output");
}
if (!middleware.includes("operatorSessionConfig")) {
  throw new Error("middleware must read operatorSessionConfig");
}
if (!middleware.includes('return unauthorized(request, "operator_auth_not_configured", 503)')) {
  throw new Error("missing operator configuration must fail closed");
}
const cron = fs.readFileSync("src/app/api/cron/think/route.ts", "utf8");
if (!cron.includes("cronAuthorizationStatus(process.env.CRON_SECRET") || !cron.includes("if (access !== 200)")) {
  throw new Error("cron must enforce its dedicated authorization before cognition");
}
if (!authority.includes("if (!allowed.has(hostname))") || !upstream.includes('redirect: "error"')) {
  throw new Error("upstream must require an exact allowlist match and reject redirects");
}

for (const route of [
  "src/app/beliefs/page.tsx",
  "src/app/predictions/page.tsx",
  "src/app/approvals/page.tsx",
  "src/app/health/page.tsx",
]) {
  const source = fs.readFileSync(route, "utf8");
  if (source.includes("MOCK_") || source.includes("@/lib/mock")) {
    throw new Error(`${route} renders mock data; live routes must show real state only`);
  }
}

console.log("Brain Observatory structural verification: PASS");
