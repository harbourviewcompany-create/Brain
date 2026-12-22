/** Deployment authentication only. Never forward a production credential to an arbitrary workflow URL. */
const origins = new Set(["https://brain-seven-puce.vercel.app", "https://brain-harbourview.vercel.app"]);
function auditConfig(env) {
  const origin = env.APP_BASE_URL;
  if (!origins.has(origin)) throw new Error("Unverified production Observatory origin");
  const mode = env.OBSERVATORY_AUDIT_AUTHORITY || "operator-session";
  if (mode === "operator-session" && env.OBSERVATORY_ACCESS_KEY) return { origin, mode, credential: env.OBSERVATORY_ACCESS_KEY };
  if (mode === "vercel-deployment-protection" && env.OBSERVATORY_VERCEL_AUDIT_BYPASS) return { origin, mode, credential: env.OBSERVATORY_VERCEL_AUDIT_BYPASS };
  throw new Error("Required production audit credential is unavailable or authority is invalid");
}
async function authenticateAuditContext(context, env = process.env) {
  const { origin, mode, credential } = auditConfig(env);
  if (mode === "operator-session") {
    const login = await context.request.post(origin + "/api/auth/login", { data: { access_key: credential }, maxRedirects: 0, timeout: 20000 });
    if (!login.ok()) throw new Error("Operator login failed: " + login.status());
  } else {
    // Obtain an origin-scoped bypass cookie for the audit browser; do not use
    // global extraHTTPHeaders that could forward a secret to external origins.
    const anonymous = await context.request.get(origin + "/api/brain/executive?activation=1", { maxRedirects: 0, timeout: 20000 });
    if (![401,403,302,307,308].includes(anonymous.status())) throw new Error("Unauthenticated production readiness was not denied");
    const login = await context.request.get(origin + "/login", {
      headers: {"x-vercel-protection-bypass": credential, "x-vercel-set-bypass-cookie": "true"},
      maxRedirects: 0, timeout: 20000,
    });
    if (login.status() !== 307 || new URL(login.headers().location || "", origin).href !== origin + "/")
      throw new Error("Hosted operator login redirect did not match expected root");
    const readiness = await context.request.get(origin + "/api/brain/executive?activation=1", { maxRedirects: 0, timeout: 20000 });
    if (!readiness.ok()) throw new Error("Hosting-authenticated readiness failed: " + readiness.status());
  }
}
module.exports = { auditConfig, authenticateAuditContext };
