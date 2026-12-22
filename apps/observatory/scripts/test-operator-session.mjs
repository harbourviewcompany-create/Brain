/**
 * Operator session unit checks.
 *
 * The BFF attaches the server-side Brain API key to everything it forwards, so
 * the signed session in front of it is the only thing separating an anonymous
 * visitor from write access to the Brain. These assertions run in
 * `npm run verify` alongside lint, typecheck and build.
 *
 * The module is compiled with the project's own TypeScript rather than having
 * its types stripped by hand, so what is exercised here is what ships.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const outDir = mkdtempSync(path.join(tmpdir(), "operator-session-"));

execFileSync(
  process.execPath,
  [
    path.join("node_modules", "typescript", "bin", "tsc"),
    "src/lib/operator-session.ts",
    "--outDir", outDir,
    "--module", "esnext",
    "--target", "es2022",
    "--moduleResolution", "bundler",
  ],
  { stdio: "inherit" }
);

// tsc emits .js; give it an .mjs extension so node loads it as an ES module
// without needing a package.json marker in the temp directory.
const emitted = path.join(outDir, "operator-session.js");
const loadable = path.join(outDir, "operator-session.mjs");
await rename(emitted, loadable);

const {
  OPERATOR_COOKIE,
  SESSION_TTL_SECONDS,
  TRUSTED_SESSION_TTL_SECONDS,
  TRUSTED_RENEW_WINDOW_SECONDS,
  TRUSTED_ABSOLUTE_TTL_SECONDS,
  renewTrustedSession,
  isTrustedRenewalNavigation,
  DEVICE_LINK_ORIGIN,
  deviceLinkMatches,
  accessKeyMatches,
  historicalOperatorRequired,
  hostedOperatorAccess,
  hostedOperatorOriginAllowed,
  operatorCookieFromHeader,
  issueSession,
  operatorSessionConfig,
  verifySession,
} = await import(pathToFileURL(loadable).href);

const config = { accessKey: "correct-horse", sessionSecret: "signing-secret" };

// --- configuration must fail closed ---
delete process.env.OBSERVATORY_ACCESS_KEY;
delete process.env.OBSERVATORY_SESSION_SECRET;
assert.equal(operatorSessionConfig(), null, "missing config must return null, not a default");

process.env.OBSERVATORY_ACCESS_KEY = "k";
assert.equal(operatorSessionConfig(), null, "half-configured must still fail closed");

process.env.OBSERVATORY_SESSION_SECRET = "s";
assert.deepEqual(operatorSessionConfig(), { accessKey: "k", sessionSecret: "s" });

// --- no custom key behind explicitly delegated hosting perimeter ---
const hosted = {
  OBSERVATORY_OPERATOR_AUTHORITY: "vercel-deployment-protection",
  VERCEL: "1",
  VERCEL_ENV: "production",
};
assert.equal(hostedOperatorAccess(hosted), true, "keyless mode is explicit and production-only");
assert.equal(hostedOperatorAccess({}), false);
assert.equal(hostedOperatorAccess({ ...hosted, OBSERVATORY_OPERATOR_AUTHORITY: undefined }), false);
assert.equal(hostedOperatorAccess({ ...hosted, OBSERVATORY_OPERATOR_AUTHORITY: "true" }), false);
assert.equal(hostedOperatorAccess({ ...hosted, VERCEL: undefined }), false);
assert.equal(hostedOperatorAccess({ ...hosted, VERCEL_ENV: "preview" }), false);
assert.equal(hostedOperatorAccess({ ...hosted, VERCEL_ENV: "development" }), false);
assert.equal(hostedOperatorAccess({ ...hosted, VERCEL_ENV: undefined }), false);
const brainUrl = "https://brain-seven-puce.vercel.app/api/brain/executive";
for (const method of ["GET", "HEAD", "OPTIONS"]) {
  assert.equal(hostedOperatorOriginAllowed(new Request(brainUrl, { method })), true);
}
for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
  assert.equal(hostedOperatorOriginAllowed(new Request(brainUrl, { method })), false);
  assert.equal(hostedOperatorOriginAllowed(new Request(brainUrl, { method, headers: { origin: "https://attacker.example" } })), false);
  assert.equal(hostedOperatorOriginAllowed(new Request(brainUrl, { method, headers: { origin: "null" } })), false);
  assert.equal(hostedOperatorOriginAllowed(new Request(brainUrl, { method, headers: { origin: "https://brain-seven-puce.vercel.app" } })), true);
}

// --- access key ---
assert.equal(await accessKeyMatches(config, "correct-horse"), true);
assert.equal(await accessKeyMatches(config, "wrong-horse"), false);
assert.equal(await accessKeyMatches(config, ""), false);
assert.equal(await accessKeyMatches(config, "correct-horse "), false, "the submitted key is not trimmed");

// --- session round trip ---
const now = 1_800_000_000;
const session = await issueSession(config, now);
assert.equal(session.maxAge, SESSION_TTL_SECONDS);
assert.equal(await verifySession(config, session.value, now), true);

// --- trusted device enrollment and signed link boundaries ---
const { createHmac } = await import("node:crypto");
const nonce = "abcdefghijklmnopqrstuv";
const expiry = String(now + 120);
const linkSignature = createHmac("sha256", config.sessionSecret)
  .update(JSON.stringify(["device-link-v1", DEVICE_LINK_ORIGIN, expiry, nonce, config.accessKey]))
  .digest("base64url");
const link = [expiry, nonce, linkSignature].join(".");
assert.equal(await deviceLinkMatches(config, link, DEVICE_LINK_ORIGIN, now), true);
assert.equal(await deviceLinkMatches(config, link, DEVICE_LINK_ORIGIN, now + 120), false);
assert.equal(await deviceLinkMatches(config, link, DEVICE_LINK_ORIGIN, now - 181), false);
assert.equal(await deviceLinkMatches(config, link, "https://example.com", now), false);
assert.equal(await deviceLinkMatches({...config, accessKey:"rotated"}, link, DEVICE_LINK_ORIGIN, now), false);
assert.equal(await deviceLinkMatches(config, link + "x", DEVICE_LINK_ORIGIN, now), false);
assert.equal(await deviceLinkMatches(config, session.value, DEVICE_LINK_ORIGIN, now), false);
const operator = {...config, accessKey: "test-only-abcdefghijklmnopqrstuvwxyz0123456789"};
const operatorLink = [expiry, nonce, createHmac("sha256", operator.accessKey)
  .update(JSON.stringify(["device-link-operator-v2", DEVICE_LINK_ORIGIN, expiry, nonce]))
  .digest("base64url")].join(".");
assert.equal(await deviceLinkMatches(operator, operatorLink, DEVICE_LINK_ORIGIN, now), true);
assert.equal(await deviceLinkMatches(operator, operatorLink, DEVICE_LINK_ORIGIN, now + 120), false);
assert.equal(await deviceLinkMatches({...operator, accessKey: "different-abcdefghijklmnopqrstuvwxyz0123456789"}, operatorLink, DEVICE_LINK_ORIGIN, now), false);
assert.equal(await deviceLinkMatches(operator, operatorLink, "https://example.com", now), false);
const weakLink = [expiry, nonce, createHmac("sha256", config.accessKey)
  .update(JSON.stringify(["device-link-operator-v2", DEVICE_LINK_ORIGIN, expiry, nonce]))
  .digest("base64url")].join(".");
assert.equal(await deviceLinkMatches(config, weakLink, DEVICE_LINK_ORIGIN, now), false);
const trusted = await issueSession(config, now, true);
assert.equal(trusted.maxAge, TRUSTED_SESSION_TTL_SECONDS);
assert.equal(await verifySession(config, trusted.value, now + SESSION_TTL_SECONDS + 1), true);
assert.equal(await verifySession(config, trusted.value, now + TRUSTED_SESSION_TTL_SECONDS), false);

// --- sliding trusted authorization, without extending legacy recovery grants ---
const near = now + TRUSTED_SESSION_TTL_SECONDS - TRUSTED_RENEW_WINDOW_SECONDS;
assert.equal(await renewTrustedSession(config, trusted.value, near - 1), null);
assert.equal(await renewTrustedSession(config, session.value, now + 1), null);
assert.equal(await renewTrustedSession(config, trusted.value, now + TRUSTED_SESSION_TTL_SECONDS), null);
assert.equal(await renewTrustedSession(config, trusted.value + "x", near), null);
assert.equal(await renewTrustedSession({...config, accessKey:"rotated"}, trusted.value, near), null);
assert.equal(await renewTrustedSession({...config, sessionSecret:"rotated"}, trusted.value, near), null);
const refreshed = await renewTrustedSession(config, trusted.value, near);
assert(refreshed);
assert.equal(refreshed.maxAge, TRUSTED_SESSION_TTL_SECONDS);
assert.equal(await verifySession(config, refreshed.value, now + TRUSTED_SESSION_TTL_SECONDS), true);
let grant = trusted;
let clock = now;
for (let i=0; i<20; i++) {
  const expiryAt = Number(grant.value.split(".")[2]);
  if (expiryAt === now + TRUSTED_ABSOLUTE_TTL_SECONDS) break;
  clock = expiryAt - TRUSTED_RENEW_WINDOW_SECONDS;
  const nextGrant = await renewTrustedSession(config, grant.value, clock);
  assert(nextGrant);
  assert.equal(Number(nextGrant.value.split(".")[1]), now);
  grant = nextGrant;
}
assert.equal(Number(grant.value.split(".")[2]), now + TRUSTED_ABSOLUTE_TTL_SECONDS);
assert.equal(await renewTrustedSession(config, grant.value, now + TRUSTED_ABSOLUTE_TTL_SECONDS - 1), null);
assert.equal(await verifySession(config, grant.value, now + TRUSTED_ABSOLUTE_TTL_SECONDS), false);
const nav = new Headers({"sec-fetch-site":"same-origin","sec-fetch-mode":"navigate","sec-fetch-dest":"document"});
assert.equal(isTrustedRenewalNavigation("GET", nav), true);
nav.set("sec-fetch-site", "none");
assert.equal(isTrustedRenewalNavigation("GET", nav), true);
assert.equal(isTrustedRenewalNavigation("POST", nav), false);
nav.set("sec-fetch-site", "cross-site");
assert.equal(isTrustedRenewalNavigation("GET", nav), false);
nav.set("sec-fetch-site", "same-origin");
nav.set("purpose", "prefetch");
assert.equal(isTrustedRenewalNavigation("GET", nav), false);
assert.equal(isTrustedRenewalNavigation("GET", new Headers()), false);

// --- expiry ---
assert.equal(
  await verifySession(config, session.value, now + SESSION_TTL_SECONDS + 1),
  false,
  "an expired session must be rejected"
);

// --- forgery ---
assert.equal(await verifySession(config, undefined, now), false);
assert.equal(await verifySession(config, "", now), false);
assert.equal(await verifySession(config, "garbage", now), false);
assert.equal(await verifySession(config, `${now + 999}.`, now), false);
assert.equal(await verifySession(config, `${now + 999}.deadbeef`, now), false, "a bad signature must be rejected");

// Extending the expiry without re-signing must not validate.
const [, signature] = session.value.split(".");
const extended = `${now + SESSION_TTL_SECONDS * 10}.${signature}`;
assert.equal(await verifySession(config, extended, now), false, "expiry is covered by the signature");

// A session signed with a different secret must not validate.
const other = await issueSession({ accessKey: "k", sessionSecret: "different-secret" }, now);
assert.equal(await verifySession(config, other.value, now), false, "sessions must not be portable across secrets");

assert.equal(historicalOperatorRequired({VERCEL:"1",BRAIN_RUNTIME_MODE:"sovereign"}),true);
assert.equal(historicalOperatorRequired({BRAIN_SOVEREIGN_MEMORY_SOURCE:"blob"}),true);
assert.equal(historicalOperatorRequired({NODE_ENV:"production",OBSERVATORY_ISOLATED_TEST:"1"}),false);
assert.equal(operatorCookieFromHeader("other=1; brain_operator=token"),"token");
assert.equal(operatorCookieFromHeader("brain_operator=a; brain_operator=b"),undefined);
assert.equal(operatorCookieFromHeader("brain_operator_fake=a"),undefined);
assert.equal(OPERATOR_COOKIE, "brain_operator");

// Exercise the actual API boundary, substituting only the upstream transport.
const { default: ts } = await import("typescript");
const routeSource = readFileSync("src/app/api/brain/[...path]/route.ts", "utf8");
const routeCompiled = ts.transpileModule(routeSource, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
  .replace('from "@/lib/operator-session"', 'from '+JSON.stringify(pathToFileURL(loadable).href))
  .replace('import { proxyToBrain } from "@/lib/brain-upstream";', 'const proxyToBrain = async () => new Response("authorized transport", {status: 200});');
const api = await import("data:text/javascript;base64," + Buffer.from(routeCompiled).toString("base64"));
const previousEnv = Object.fromEntries(["VERCEL","BRAIN_RUNTIME_MODE","BRAIN_SOVEREIGN_MEMORY_SOURCE","OBSERVATORY_ACCESS_KEY","OBSERVATORY_SESSION_SECRET"].map(k=>[k,process.env[k]]));
try {
  process.env.VERCEL = "1";
  process.env.BRAIN_RUNTIME_MODE = "sovereign";
  process.env.BRAIN_SOVEREIGN_MEMORY_SOURCE = "blob";
  delete process.env.OBSERVATORY_ACCESS_KEY;
  delete process.env.OBSERVATORY_SESSION_SECRET;
  const req = (cookie) => new Request("https://brain.example/api/brain/beliefs", {headers: cookie ? {cookie} : {}});
  const context = {params: Promise.resolve({path:["beliefs"]})};
  assert.equal((await api.GET(req(),context)).status,503,"unconfigured historical API denies data");
  process.env.OBSERVATORY_ACCESS_KEY = config.accessKey;
  process.env.OBSERVATORY_SESSION_SECRET = config.sessionSecret;
  assert.equal((await api.GET(req(),context)).status,401,"anonymous historical API denies data");
  const valid = (await issueSession(config)).value;
  assert.equal((await api.GET(req("brain_operator="+valid+"; brain_operator="+valid),context)).status,401,"duplicate cookie rejected at actual API boundary");
  assert.equal((await api.GET(req("brain_operator="+valid),context)).status,200,"authenticated operator reaches read transport");
} finally {
  for (const [key,value] of Object.entries(previousEnv)) { if (value===undefined) delete process.env[key]; else process.env[key]=value; }
}
console.log("Operator session verification: PASS");
