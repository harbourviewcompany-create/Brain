/**
 * Test the application-side contract using an isolated production build and
 * synthetic hosting environment. Does not attest Vercel's actual perimeter.
 * No production secrets, storage, runtime mode or provider URLs are inherited.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";

const portProbe = createServer();
portProbe.listen(0, "127.0.0.1");
await once(portProbe, "listening");
const { port } = portProbe.address();
await new Promise(resolve => portProbe.close(resolve));
const base = "http://localhost:" + port;
const env = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  NODE_ENV: "production",
  NEXT_TELEMETRY_DISABLED: "1",
  OBSERVATORY_ISOLATED_TEST: "1",
  OBSERVATORY_OPERATOR_AUTHORITY: "vercel-deployment-protection",
  VERCEL: "1",
  VERCEL_ENV: "production",
};
const child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(port)], {
  env, stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stdout.on("data", chunk => { log = (log + chunk).slice(-8000); });
child.stderr.on("data", chunk => { log = (log + chunk).slice(-8000); });
async function request(path, init) {
  return fetch(base + path, { redirect: "manual", signal: AbortSignal.timeout(5000), ...init });
}
try {
  let ready = false;
  for (let attempt = 0; attempt < 50 && child.exitCode === null; attempt++) {
    try { if ((await request("/login")).status === 307) { ready = true; break; } }
    catch { /* server starting */ }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  assert.equal(ready, true, "hosted mode must redirect the old login route");
  const login = await request("/login?next=//attacker.example");
  assert.equal(login.status, 307);
  assert.equal(new URL(login.headers.get("location"), base).pathname, "/");
  assert.equal(new URL(login.headers.get("location"), base).origin, base);
  const root = await request("/");
  assert.equal(root.status, 200);
  assert.equal(root.headers.get("set-cookie")?.includes("brain_operator") ?? false, false);
  assert.match(root.headers.get("cache-control") ?? "", /no-store/);
  const health = await request("/api/brain/health");
  assert.equal(health.status, 503, "the unconfigured runtime must stay blocked even with hosted access");
  assert.equal((await health.json()).detail, "brain_runtime_authority_unavailable");
  const unknownPath = await request("/api/brain/not-an-allowed-path");
  assert.equal(unknownPath.status, 404);
  assert.equal((await unknownPath.json()).detail, "path_not_allowed");
  const activation = await request("/api/brain/executive?activation=1");
  assert.equal(activation.status, 200);
  const readiness = await activation.json();
  assert.equal(readiness.mode, "legacy");
  assert.equal(readiness.production_enabled, false);
  for (const path of ["/api/brain/executive", "/api/brain/learning", "/api/brain/health"]) {
    const denied = await request(path, { method: "POST", headers: { origin: "https://attacker.example", "content-type": "application/json" }, body: "{}" });
    assert.equal(denied.status, 403, path + " must reject cross-site mutation");
  }
  for (const path of ["/api/auth/login", "/api/auth/logout"]) {
    assert.equal((await request(path, { method: "POST", headers: { origin: base } })).status, 404);
  }
  const execution = await request("/api/brain/executive", { method: "POST", headers: { origin: base, "content-type": "application/json" }, body: '{"next_cycle":true}' });
  assert.equal(execution.status, 503, "isolated hosted authorization must not activate execution");
  console.log("Hosted Observatory HTTP contract: keyless navigation, BFF, readiness, cross-origin denial, inactive execution, retired login/logout PASS");
} catch (error) {
  console.error(log);
  throw error;
} finally {
  child.kill("SIGTERM");
  if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
}
