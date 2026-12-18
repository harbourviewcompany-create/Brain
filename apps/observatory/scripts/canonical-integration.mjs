/**
 * Canonical Python API / BFF integration. All state, identities and certificates
 * are synthetic; the process environment is constructed rather than inherited.
 * Runs only against loopback and a fresh temporary database.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve("../..");
const temp = mkdtempSync(path.join(tmpdir(), "brain-canonical-fixture-"));
const python = process.env.PYTHON_EXECUTABLE || "python";
const browserBase = "http://127.0.0.1:3001";
const origin = "https://observatory.fixture";
const apiBase = "https://127.0.0.1/api";
const apiKey = "synthetic-canonical-api-key";
const operatorKey = "synthetic-canonical-operator-key";
const steps = [];
let backend, frontend;
const processes = new Set();
const safeEnv = Object.fromEntries(["PATH", "HOME", "LANG", "LC_ALL", "SYSTEMROOT"].filter(k => process.env[k]).map(k => [k, process.env[k]]));
function launch(command, args, cwd, env) {
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  const collect = chunk => { log = (log + chunk.toString()).slice(-12000); };
  child.stdout.on("data", collect); child.stderr.on("data", collect);
  const state = { child, getLog: () => log, spawnError: null };
  child.on("error", err => { state.spawnError = err; });
  processes.add(state);
  return state;
}
async function stop(state) {
  if (!state) return;
  if (state.child.exitCode === null && state.child.signalCode === null && state.child.pid) {
    const exited = new Promise(resolve => state.child.once("exit", resolve));
    state.child.kill("SIGTERM");
    let timer;
    await Promise.race([exited, new Promise(resolve => { timer = setTimeout(resolve, 3000); })]);
    clearTimeout(timer);
    if (state.child.exitCode === null && state.child.signalCode === null) {
      state.child.kill("SIGKILL"); await exited;
    }
  }
  processes.delete(state);
}
async function waitFor(url, state) {
  for (let i=0; i<80; i++) {
    if (state.spawnError || state.child.exitCode !== null || state.child.signalCode !== null) throw Error("fixture service exited");
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(1000), redirect:"error" });
      if (r.ok) return;
    } catch { /* startup race */ }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw Error("fixture startup timed out");
}
const baseEnv = { ...safeEnv, BRAIN_ENV:"production", BRAIN_API_KEY:apiKey, BRAIN_EXTERNAL_ACTIONS_ENABLED:"false" };
function startPython() {
  return launch(python, ["-m","uvicorn","api.index:app","--host","127.0.0.1","--port","443",
    "--ssl-keyfile",path.join(temp,"key.pem"),"--ssl-certfile",path.join(temp,"cert.pem")],root,
    { ...baseEnv, BRAIN_STORAGE_BACKEND:"turso", TURSO_DATABASE_URL:path.join(temp,"fixture.sqlite"), BRAIN_INLINE_COGNITION:"0" });
}
function startNext(key=apiKey) {
  return launch(process.execPath,["node_modules/next/dist/bin/next","start","-H","127.0.0.1","-p","3001"],process.cwd(),
    { ...safeEnv, NODE_ENV:"production", NODE_EXTRA_CA_CERTS:path.join(temp,"cert.pem"),
      BRAIN_RUNTIME_MODE:"python", BRAIN_API_URL:apiBase, BRAIN_API_ALLOWED_HOSTS:"127.0.0.1",
      BRAIN_API_KEY:key, BRAIN_UPSTREAM_ACCEPTS_OIDC:"false", OBSERVATORY_ALLOWED_ORIGINS:origin,
      OBSERVATORY_ACCESS_KEY:operatorKey, OBSERVATORY_SESSION_SECRET:"synthetic-integration-session-secret-32-bytes" });
}
async function response(route, options={}) {
  return fetch(browserBase+route, { ...options, redirect:"manual", signal:AbortSignal.timeout(15000) });
}
async function login() {
  const r=await response("/api/auth/login",{method:"POST",headers:{"origin":origin,"content-type":"application/json"},body:JSON.stringify({access_key:operatorKey})});
  if (!r.ok) {
    const payload=await r.json().catch(()=>null);
    const detail=typeof payload?.detail==="string"&&/^[a-z_]{1,80}$/.test(payload.detail)?payload.detail:"unclassified";
    throw Error("canonical operator login failed: "+r.status+" "+detail);
  }
  const cookie = r.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie?.startsWith("brain_operator="));
  return cookie;
}
async function read(route,cookie) {
  const r=await response("/api/brain/"+route,{headers:{cookie}});
  assert.equal(r.status,200,"canonical read "+route);
  // Both no-store and private, no-store prohibit cache storage; middleware intentionally adds private.
  const directives = (r.headers.get("cache-control") || "").split(",").map(v=>v.trim().toLowerCase());
  assert.ok(directives.includes("no-store"), "canonical protected response must prohibit storage: "+route);
  assert.ok(!directives.some(v=>v==="public"||v.startsWith("s-maxage=")||v.startsWith("max-age=")), "conflicting cache directives: "+route);
  const body=await r.text();
  assert.ok(!body.includes(apiKey)&&!body.includes(operatorKey),"credential leaked");
  return JSON.parse(body);
}
const signalKey = "b4e1e240-6738-4be7-8974-c05a533d2d21";
async function command(cookie, requestOrigin=origin, claim="Synthetic durable signal") {
  return response("/api/brain/signals/keyed",{method:"POST",headers:{cookie,origin:requestOrigin,"content-type":"application/json"},
    body:JSON.stringify({content:"Synthetic canonical integration",claim,source_key:"operator",process_now:false,idempotency_key:signalKey})});
}
try {
  // Readiness checks use the generated certificate; the Next process trusts only that additional CA.
  execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-subj","/CN=127.0.0.1",
    "-addext","subjectAltName=IP:127.0.0.1","-keyout",path.join(temp,"key.pem"),"-out",path.join(temp,"cert.pem")],{stdio:"ignore"});
  const waitBackend=async state=>{
    for(let i=0;i<80;i++){
      if(state.spawnError||state.child.exitCode!==null||state.child.signalCode!==null) throw Error("Python fixture exited");
      try {
        execFileSync(python,["-c","import ssl,urllib.request,sys; c=ssl.create_default_context(cafile=sys.argv[1]); r=urllib.request.urlopen('https://127.0.0.1/api/health',context=c,timeout=1); assert r.status==200",path.join(temp,"cert.pem")],{stdio:"ignore",env:safeEnv,timeout:3000});
        return;
      } catch { await new Promise(resolve=>setTimeout(resolve,250)); }
    }
    throw Error("Python fixture readiness timed out");
  };
  const compiled=path.join(temp,"contracts");
  mkdirSync(compiled);
  execFileSync(process.execPath,["node_modules/typescript/bin/tsc","src/lib/operator-foundation.ts","--outDir",compiled,"--module","esnext","--target","es2022","--moduleResolution","bundler","--strict"],{stdio:"inherit",env:safeEnv});
  renameSync(path.join(compiled,"operator-foundation.js"),path.join(compiled,"operator-foundation.mjs"));
  const {SURFACES,decodeObservation,decodeReceipt,decodeKeyedReceipt,decodeCognitiveActivity}=await import(pathToFileURL(path.join(compiled,"operator-foundation.mjs")).href);
  backend=startPython(); await waitBackend(backend);
  frontend=startNext(); await waitFor(browserBase+"/login",frontend);
  assert.equal((await response("/api/brain/beliefs")).status,401);
  const cookie=await login();
  assert.equal((await response("/api/brain/cognitive-activity")).status,401);
  const activity=decodeCognitiveActivity(await read("cognitive-activity",cookie));
  assert.ok(activity.execution,"canonical runtime must expose durable ownership");
  assert.equal(activity.execution.held,false);
  assert.equal(activity.execution.items.length,0);
  const health=await read("health",cookie);
  assert.equal(health.persistence,"turso");
  assert.equal(health.database,"connected");
  assert.equal(health.continuous_daemon,false);
  const runner=await read("runner/status",cookie);
  assert.equal(runner.source,"durable","counters must come from the durable ledger");
  assert.equal(runner.inbox.pending,0,"fresh database must have no pending commands");
  assert.equal(runner.inbox.total,0);
  const before=health.heartbeat.ticks;
  for(const surface of SURFACES) decodeObservation(surface,await read(surface,cookie));
  const diagnostic=await response("/api/brain-status",{headers:{cookie}});
  assert.equal(diagnostic.status,200);
  assert.equal((await diagnostic.json()).bff,"ok");
  assert.equal((await read("health",cookie)).heartbeat.ticks,before);
  steps.push("Actual canonical Python health and all eight observation contracts; reads do not advance cycles");
  const denied=await command(cookie,"https://untrusted.example");
  assert.equal(denied.status,403);
  const accepted=await command(cookie);
  assert.equal(accepted.status,200);
  const receipt=decodeKeyedReceipt(await accepted.json(),signalKey);
  assert.equal(receipt.status,"pending");
  assert.equal((await response("/api/brain/signals/keyed/"+signalKey)).status,401);
  assert.deepEqual(decodeKeyedReceipt(await read("signals/keyed/"+signalKey,cookie),signalKey),receipt);
  const missing=await response("/api/brain/signals/keyed/00000000-0000-4000-8000-000000000001",{headers:{cookie}});
  assert.equal(missing.status,404);
  const replay=await command(cookie);
  assert.equal(replay.status,200);
  assert.deepEqual(decodeReceipt(await replay.json()),receipt,"retry must return original receipt");
  const conflict=await command(cookie,origin,"Conflicting signal");
  assert.equal(conflict.status,409);
  assert.equal((await conflict.json()).detail,"signal_idempotency_conflict");
  const acceptedRunner=await read("runner/status",cookie);
  assert.equal(acceptedRunner.inbox.pending,1,"exactly one durable pending command");
  assert.equal(acceptedRunner.inbox.total,1);
  assert.equal(acceptedRunner.signals_enqueued,1);
  assert.equal(acceptedRunner.total_processed,0);
  const listed=await read("signals",cookie);
  assert.equal(listed.items.filter(x=>x.id===receipt.id).length,1);
  decodeObservation("signals",listed);
  steps.push("Real canonical mutation accepted once; forged origin denied; durable signal event observable");
  await stop(backend); backend=startPython(); await waitBackend(backend);
  const restarted=await read("signals",cookie);
  const restartedRunner=await read("runner/status",cookie);
  assert.deepEqual(decodeKeyedReceipt(await read("signals/keyed/"+signalKey,cookie),signalKey),receipt);
  const coldReplay=await command(cookie);
  assert.equal(coldReplay.status,200);
  assert.deepEqual(decodeReceipt(await coldReplay.json()),receipt,"cold retry must return original receipt");
  assert.equal(restartedRunner.source,"durable");
  assert.equal(restartedRunner.signals_enqueued,1,"canonical enqueue counter survives restart");
  assert.equal(restartedRunner.inbox.pending,1,"pending command survives independent API restart");
  assert.equal(restartedRunner.inbox.total,1);
  assert.equal(restartedRunner.inbox.processing,0);
  assert.equal(restartedRunner.inbox.completed,0);
  assert.equal(restartedRunner.inbox.failed,0);
  assert.equal(restartedRunner.total_processed,0);
  // Inspect the exact persisted UUID via an independent read-only SQLite connection.
  // No row payload, credentials or database contents are logged.
  execFileSync(python,["-c",
    "import sqlite3,sys; from pathlib import Path; c=sqlite3.connect(Path(sys.argv[1]).resolve().as_uri()+'?mode=ro',uri=True); rows=c.execute('SELECT id,status,attempts FROM brain_sensory_inbox').fetchall(); assert rows==[(sys.argv[2],'pending',0)]; c.close()",
    path.join(temp,"fixture.sqlite"),receipt.id],{stdio:"inherit",env:safeEnv,timeout:5000});

  assert.equal(restarted.items.filter(x=>x.id===receipt.id).length,1);
  assert.equal(restarted.items.length,listed.items.length);
  decodeObservation("signals",restarted);
  steps.push("Exact pending command identity, state and event history preserved across independent Python process restart");
  await stop(frontend); frontend=startNext("synthetic-invalid-upstream-key"); await waitFor(browserBase+"/login",frontend);
  const wrong=await response("/api/brain/beliefs",{headers:{cookie}});
  assert.equal(wrong.status,502);
  assert.equal((await wrong.json()).detail,"brain_upstream_identity_rejected");
  steps.push("Upstream credential failure distinguished from operator expiry");
  assert.ok(!backend.getLog().includes("durable cognition counters unavailable"),"durable counter fallback is forbidden in this gate");
  await stop(frontend); frontend=null;
  await stop(backend); backend=null;
  console.log("Canonical HTTPS Python/BFF integration and durable pending inbox: PASS");
} catch(error) {
  // Service logs can contain synthetic fixture data only. Never upload DB, key or cookies.
  console.error("Canonical integration failed:",String(error));
  for(const state of processes) console.error(state.getLog());
  process.exitCode=1;
} finally {
  await Promise.all([...processes].map(stop));
  mkdirSync("evidence",{recursive:true});
  writeFileSync("evidence/canonical-integration.json",JSON.stringify({steps,passed:!process.exitCode},null,2));
  rmSync(temp,{recursive:true,force:true});
}
