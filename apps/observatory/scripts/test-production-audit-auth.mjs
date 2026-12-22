import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { auditConfig, authenticateAuditContext } = require("./production-audit-auth.cjs");
const origin = "https://brain-seven-puce.vercel.app";
const legacy = { APP_BASE_URL: origin, OBSERVATORY_ACCESS_KEY: "fixture-only" };
const hosted = { APP_BASE_URL: origin, OBSERVATORY_AUDIT_AUTHORITY: "vercel-deployment-protection", OBSERVATORY_VERCEL_AUDIT_BYPASS: "fixture-only" };
assert.equal(auditConfig(legacy).mode, "operator-session");
assert.equal(auditConfig(hosted).mode, "vercel-deployment-protection");
for (const invalid of [{...hosted,APP_BASE_URL:"https://evil.example"}, {...hosted,APP_BASE_URL:origin+"@evil.example"}, {...hosted,OBSERVATORY_VERCEL_AUDIT_BYPASS:""}, {...legacy,OBSERVATORY_ACCESS_KEY:""}, {...legacy,OBSERVATORY_AUDIT_AUTHORITY:"unknown"}]) {
  assert.throws(()=>auditConfig(invalid));
}
const calls = [];
let responses = [];
const context = { request: {
  get: async (url, options) => {calls.push({url,options}); return responses.shift()},
  post: async (url, options) => {calls.push({url,options}); return responses.shift()},
}};
const response = (status, location) => ({status:()=>status,ok:()=>status>=200&&status<300,headers:()=>({location})});
responses=[response(200)];
await authenticateAuditContext(context,legacy);
assert.equal(calls[0].url,origin+"/api/auth/login");
assert.equal(calls[0].options.maxRedirects,0);
calls.length=0;
responses=[response(401),response(307,origin+"/"),response(200)];
await authenticateAuditContext(context,hosted);
assert.equal(calls.length,3);
assert.equal(calls[0].options.headers,undefined);
assert.deepEqual(calls[1].options.headers,{"x-vercel-protection-bypass":"fixture-only","x-vercel-set-bypass-cookie":"true"});
assert.equal(calls[2].options.headers,undefined);
assert.ok(calls.every(c=>new URL(c.url).origin===origin&&c.options.maxRedirects===0));
responses=[response(200)];
await assert.rejects(authenticateAuditContext(context,hosted),/not denied/);
responses=[response(401),response(307,"https://evil.example/")];
await assert.rejects(authenticateAuditContext(context,hosted),/redirect/);
responses=[response(401),response(307,origin+"/"),response(401)];
await assert.rejects(authenticateAuditContext(context,hosted),/readiness failed/);
console.log("Production audit authority: exact origin, legacy fallback, scoped bypass and fail-closed probes PASS");
