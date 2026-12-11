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
import { createHmac } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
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
    "src/lib/runtime-authority.ts",
    "src/lib/bounded-http.ts",
    "src/lib/operator-navigation.ts",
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
  accessKeyMatches,
  issueSession,
  operatorSessionConfig,
  operatorAuthorizationStatus,
  cronAuthorizationStatus,
  verifySession,
  readOperatorCookie,
  mutationOriginStatus,
  safeRuntimeSegments,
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
const [version, expiry, nonce, signature] = session.value.split(".");
const extended = `${version}.${now + SESSION_TTL_SECONDS * 10}.${nonce}.${signature}`;
assert.equal(await verifySession(config, extended, now), false, "expiry is covered by the signature");

// A session signed with a different secret must not validate.
const other = await issueSession({ accessKey: "k", sessionSecret: "different-secret" }, now);
assert.equal(await verifySession(config, other.value, now), false, "sessions must not be portable across secrets");

// An access-key rotation must revoke sessions even when the signing secret is unchanged.
assert.equal(await verifySession({...config,accessKey:"rotated-access-key"},session.value,now),false);
const second = await issueSession(config,now);
assert.notEqual(second.value,session.value,"same-second logins must mint distinct sessions");
assert.equal(await verifySession(config,second.value,now),true);
assert.equal(await verifySession(config,`${version}.${expiry}.${second.value.split(".")[2]}.${signature}`,now),false);
assert.equal(await verifySession(config,session.value,now+SESSION_TTL_SECONDS),false);
assert.equal(await verifySession(config,session.value,now-61),false,"future validity must be bounded");
assert.equal(await verifySession(config,session.value,now-60),true,"allow bounded clock skew");
assert.equal(await verifySession(config,"x".repeat(129),now),false);
const oldSignature = createHmac("sha256",config.sessionSecret).update(`v1:${expiry}`).digest("base64url");
assert.equal(await verifySession(config,`${expiry}.${oldSignature}`,now),false,"legacy unbound sessions must be invalidated");
assert.equal(OPERATOR_COOKIE, "brain_operator");

console.log("Operator session verification: PASS");

assert.equal(await operatorAuthorizationStatus(null, undefined), 503);
assert.equal(await operatorAuthorizationStatus(null, "forged"), 503);
assert.equal(await operatorAuthorizationStatus(config, undefined), 401);
assert.equal(await operatorAuthorizationStatus(config, "forged"), 401);
const current = await issueSession(config);
assert.equal(await operatorAuthorizationStatus(config, current.value), 200);
assert.equal(cronAuthorizationStatus(undefined, null), 503);
assert.equal(cronAuthorizationStatus("", "Bearer anything"), 503);
assert.equal(cronAuthorizationStatus("scheduler-fixture", null), 401);
assert.equal(cronAuthorizationStatus("scheduler-fixture", "Bearer wrong"), 401);
assert.equal(cronAuthorizationStatus("scheduler-fixture", "Bearer scheduler-fixture"), 200);
console.log("Protected operator and scheduler authorization: PASS");

const authorityFile = path.join(outDir, "runtime-authority.mjs");
await rename(path.join(outDir, "runtime-authority.js"), authorityFile);
const { resolveRuntimeAuthority } = await import(pathToFileURL(authorityFile).href);
const valid = {
  BRAIN_RUNTIME_MODE: "python", BRAIN_API_URL: "https://fixture.example/api",
  BRAIN_API_ALLOWED_HOSTS: "fixture.example",
};
assert.deepEqual(resolveRuntimeAuthority(valid), { kind: "python", base: "https://fixture.example/api" });
for (const env of [
  {}, { ...valid, BRAIN_RUNTIME_MODE: "" }, { ...valid, BRAIN_API_URL: "" },
  { ...valid, BRAIN_API_ALLOWED_HOSTS: "" }, { ...valid, BRAIN_API_ALLOWED_HOSTS: "other.example" },
  { ...valid, BRAIN_API_URL: "https://evil.example/api" },
  { ...valid, BRAIN_API_URL: "http://fixture.example/api" },
  { ...valid, BRAIN_API_URL: "https://user@fixture.example/api" },
  { ...valid, BRAIN_API_URL: "https://fixture.example:8443/api" },
  { ...valid, BRAIN_API_URL: "https://fixture.example/api?x=1" },
  { ...valid, BRAIN_API_URL: "https://fixture.example/api#fragment" },
  { ...valid, BRAIN_API_URL: "https://legacy.railway.app/api", BRAIN_API_ALLOWED_HOSTS: "legacy.railway.app" },
  { ...valid, BRAIN_API_URL: "https://legacy.fly.dev/api", BRAIN_API_ALLOWED_HOSTS: "legacy.fly.dev" },
  { BRAIN_RUNTIME_MODE: "sovereign_fixture", DATABASE_URL: "fixture-secret" },
  { BRAIN_RUNTIME_MODE: "sovereign_fixture", BLOB_READ_WRITE_TOKEN: "fixture-secret" },
  { BRAIN_RUNTIME_MODE: "sovereign_fixture", VERCEL_ENV: "production" },
  { ...valid, BRAIN_RUNTIME_MODE: "sovereign_fixture" },
]) assert.equal(resolveRuntimeAuthority(env).kind, "unavailable");
assert.deepEqual(resolveRuntimeAuthority({ BRAIN_RUNTIME_MODE: "sovereign_fixture" }), { kind: "sovereign_fixture" });
console.log("Explicit runtime authority: PASS");

const h = (origin, site) => new Headers({ ...(origin ? { origin } : {}), ...(site ? { "sec-fetch-site": site } : {}) });
const production = { VERCEL_ENV: "production", OBSERVATORY_ALLOWED_ORIGINS: "https://brain.example" };
assert.equal(mutationOriginStatus(h("https://brain.example", "same-origin"), production), 200);
assert.equal(mutationOriginStatus(h("https://brain.example"), production), 200);
for (const origin of [undefined, "null", "https://brain.example.evil.test", "http://brain.example", "https://brain.example:444"])
  assert.equal(mutationOriginStatus(h(origin), production), 403);
assert.equal(mutationOriginStatus(h("https://brain.example", "same-site"), production), 403);
assert.equal(mutationOriginStatus(h("https://brain.example"), {}), 503);
assert.equal(mutationOriginStatus(h("https://brain.example"), { OBSERVATORY_ALLOWED_ORIGINS: "https://brain.example/path" }), 503);
assert.equal(mutationOriginStatus(h("http://127.0.0.1:3000"), { BRAIN_RUNTIME_MODE: "sovereign_fixture" }), 200);
assert.equal(mutationOriginStatus(h("http://127.0.0.1:3000"), { BRAIN_RUNTIME_MODE: "sovereign_fixture", VERCEL_ENV: "production" }), 503);
assert.equal(readOperatorCookie(new Headers({cookie:"other=x; brain_operator=token"})), "token");
assert.equal(readOperatorCookie(new Headers({cookie:"brain_operator=a; brain_operator=b"})), undefined);
assert.equal(safeRuntimeSegments(["beliefs","id-123"]), true);
for (const segments of [[], ["beliefs",".."], ["beliefs","%2f"], ["beliefs","a/b"], ["beliefs","a\\b"], ["beliefs",""]])
  assert.equal(safeRuntimeSegments(segments), false);
console.log("Independent route security contracts: PASS");

const boundedFile = path.join(outDir, "bounded-http.mjs");
await rename(path.join(outDir, "bounded-http.js"), boundedFile);
const { readBoundedUtf8, declaredBodyTooLarge, BodyLimitError, upstreamFailure } = await import(pathToFileURL(boundedFile).href);
assert.equal(await readBoundedUtf8(null, 10), "");
const encoded = new TextEncoder().encode("a€b");
const split = new ReadableStream({start(controller) { controller.enqueue(encoded.slice(0,2)); controller.enqueue(encoded.slice(2)); controller.close(); }});
assert.equal(await readBoundedUtf8(split, 5), "a€b");
await assert.rejects(readBoundedUtf8(new Response("123456").body,5), BodyLimitError);
await assert.rejects(readBoundedUtf8(new Response(new Uint8Array([0xff])).body,5));
assert.equal(declaredBodyTooLarge(new Headers({"content-length":"6"}),5),true);
assert.equal(declaredBodyTooLarge(new Headers({"content-length":"5"}),5),false);
assert.equal(declaredBodyTooLarge(new Headers(),5),false);
const rejectedIdentity = upstreamFailure(401);
assert.equal(rejectedIdentity.status,502);
assert.deepEqual(await rejectedIdentity.json(),{detail:"brain_upstream_identity_rejected"});
assert.equal(upstreamFailure(503).status,502);
assert.equal(upstreamFailure(403),null);
assert.equal(upstreamFailure(200),null);
console.log("Bounded UTF-8 transport and upstream identity separation: PASS");

const navigationFile = path.join(outDir,"operator-navigation.mjs");
await rename(path.join(outDir,"operator-navigation.js"),navigationFile);
const { safeOperatorNext } = await import(pathToFileURL(navigationFile).href);
assert.equal(safeOperatorNext("/visualization?mode=live#graph"),"/visualization?mode=live#graph");
for (const unsafe of [null,"https://evil.example","//evil.example","/\\evil.example","/\n/evil.example","/\t/evil.example","/login","/api/brain/health"])
  assert.equal(safeOperatorNext(unsafe),"/");
console.log("Operator navigation safety: PASS");

// A path that is local before normalization must remain local after normalization.
for (const unsafe of ["/a/..//evil.example","/%2e%2e//evil.example","/a/%2E%2E//evil.example","/api","/login/","/a/../api","/a/../login/"])
  assert.equal(safeOperatorNext(unsafe),"/", "normalized redirect must remain safe");
for (const safe of ["/a/../visualization?mode=live#graph","/visualization?next=//example.com"])
  assert.equal(new URL(safeOperatorNext(safe),"https://observatory.invalid").origin,"https://observatory.invalid");
console.log("Normalized navigation safety: PASS");
