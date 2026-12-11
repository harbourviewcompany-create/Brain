/**
 * Operator session signing for the Observatory.
 *
 * Missing or incomplete operator credentials deny protected requests.
 *
 * Uses Web Crypto only, so the same code runs in the Edge middleware runtime and
 * in Node route handlers.
 */

export const OPERATOR_COOKIE = "brain_operator";

/** Sessions are deliberately short. Re-entering the access key is cheap. */
export const SESSION_TTL_SECONDS = 60 * 60 * 12;

const SESSION_VERSION = "v2";
const MAX_CLOCK_SKEW_SECONDS = 60;
const encoder = new TextEncoder();

export type SessionConfig = {
  accessKey: string;
  sessionSecret: string;
};

/**
 * Read the operator-auth configuration. Returns null when either half is
 * missing. Protected callers must fail closed.
 */
export function operatorSessionConfig(): SessionConfig | null {
  const accessKey = (process.env.OBSERVATORY_ACCESS_KEY || "").trim();
  const sessionSecret = (process.env.OBSERVATORY_SESSION_SECRET || "").trim();
  if (!accessKey || !sessionSecret) return null;
  return { accessKey, sessionSecret };
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sign(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return base64url(new Uint8Array(signature));
}

/**
 * Constant-time string comparison. Compares every character regardless of where
 * the first difference is, so an attacker cannot narrow a value by timing.
 */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i += 1) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

/** Verify a submitted access key against the configured one. */
export async function accessKeyMatches(config: SessionConfig, submitted: string): Promise<boolean> {
  // Compare digests rather than the raw values so that a length difference
  // does not itself leak through the early return in timingSafeEqual.
  const [expected, candidate] = await Promise.all([
    sign(config.sessionSecret, `key:${config.accessKey}`),
    sign(config.sessionSecret, `key:${submitted}`),
  ]);
  return timingSafeEqual(expected, candidate);
}

/** Bind sessions to the current access key as well as the signing secret.
 * Key rotation invalidates old sessions without storing an extra credential.
 * JSON framing avoids ambiguous concatenation of the secret-dependent fields.
 */
function sessionPayload(config: SessionConfig, expiresAt: number, nonce: string): string {
  return JSON.stringify([SESSION_VERSION, expiresAt, nonce, config.accessKey]);
}

/** Mint a cookie value that expires `SESSION_TTL_SECONDS` from `nowSeconds`. */
export async function issueSession(
  config: SessionConfig,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): Promise<{ value: string; maxAge: number }> {
  const expiresAt = nowSeconds + SESSION_TTL_SECONDS;
  const nonce = base64url(crypto.getRandomValues(new Uint8Array(16)));
  const signature = await sign(config.sessionSecret, sessionPayload(config, expiresAt, nonce));
  return { value: `${SESSION_VERSION}.${expiresAt}.${nonce}.${signature}`, maxAge: SESSION_TTL_SECONDS };
}

/** Return true only for a well-formed, correctly signed, unexpired session. */
export async function verifySession(
  config: SessionConfig,
  value: string | undefined,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  if (!value || value.length > 128) return false;
  const parts = value.split(".");
  if (parts.length !== 4) return false;
  const [version, rawExpiry, nonce, signature] = parts;
  if (version !== SESSION_VERSION || !/^[1-9]\d{0,15}$/.test(rawExpiry) ||
      !/^[A-Za-z0-9_-]{22}$/.test(nonce) || !/^[A-Za-z0-9_-]{43}$/.test(signature)) return false;

  const expiresAt = Number(rawExpiry);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= nowSeconds ||
      expiresAt > nowSeconds + SESSION_TTL_SECONDS + MAX_CLOCK_SKEW_SECONDS) return false;

  const expected = await sign(config.sessionSecret, sessionPayload(config, expiresAt, nonce));
  return timingSafeEqual(expected, signature);
}

/** Cookie attributes shared by the login and logout routes. */
export function sessionCookieOptions(maxAge: number) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge,
  };
}

/** HTTP status for protected operator access, including configuration failures. */
export async function operatorAuthorizationStatus(
  config: SessionConfig | null, cookie: string | undefined,
): Promise<200 | 401 | 503> {
  if (!config) return 503;
  return await verifySession(config, cookie) ? 200 : 401;
}

/** A scheduler must present its configured bearer secret; absence is not permission. */
export function cronAuthorizationStatus(
  secret: string | undefined, authorization: string | null,
): 200 | 401 | 503 {
  const configured = (secret || "").trim();
  if (!configured) return 503;
  return timingSafeEqual(authorization || "", `Bearer ${configured}`) ? 200 : 401;
}


/** Independent route authorization; middleware is not the sole security boundary. */
export function readOperatorCookie(headers: Headers): string | undefined {
  const matches = (headers.get("cookie") || "").split(";").map(part => part.trim())
    .filter(part => part.startsWith(OPERATOR_COOKIE + "="));
  return matches.length === 1 ? matches[0].slice(OPERATOR_COOKIE.length + 1) : undefined;
}

export async function authorizeOperatorRequest(request: Request): Promise<Response | null> {
  const status = await operatorAuthorizationStatus(operatorSessionConfig(), readOperatorCookie(request.headers));
  if (status === 200) return null;
  return Response.json({ detail: status === 503 ? "operator_auth_not_configured" : "operator_session_required" },
    { status, headers: { "cache-control": "no-store" } });
}

/** Explicit origin configuration, never trust a forwarded Host to select trusted origins.
 * Loopback is permitted only inside the isolated, non-production fixture.
 */
export function mutationOriginStatus(headers: Headers, env: Record<string, string | undefined>): 200 | 403 | 503 {
  const origins = new Set<string>();
  for (const value of (env.OBSERVATORY_ALLOWED_ORIGINS || "").split(",")) {
    const raw = value.trim();
    if (!raw) continue;
    try {
      const url = new URL(raw);
      if (url.protocol !== "https:" || url.origin !== raw) return 503;
      origins.add(raw);
    } catch { return 503; }
  }
  if (env.BRAIN_RUNTIME_MODE === "sovereign_fixture" && env.VERCEL_ENV !== "production" &&
      !env.VERCEL && !env.DATABASE_URL && !env.BLOB_READ_WRITE_TOKEN) origins.add("http://127.0.0.1:3000");
  if (!origins.size) return 503;
  const origin = headers.get("origin");
  const site = headers.get("sec-fetch-site");
  if (!origin || !origins.has(origin) || (site !== null && site !== "same-origin")) return 403;
  return 200;
}
export function authorizeMutationOrigin(request: Request): Response | null {
  const status = mutationOriginStatus(request.headers, process.env);
  return status === 200 ? null : Response.json({ detail: status === 503 ? "operator_origin_not_configured" : "operator_origin_rejected" },
    { status, headers: { "cache-control": "no-store" } });
}

/** Only unambiguous path segments may be forwarded to the runtime. */
export function safeRuntimeSegments(segments: string[]): boolean {
  return segments.length > 0 && segments.length <= 12 &&
    segments.every(segment => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$/.test(segment) && segment !== "." && segment !== "..");
}
