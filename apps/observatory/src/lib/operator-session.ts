/**
 * Operator session signing for the Observatory.
 *
 * Optional gate: when OBSERVATORY_ACCESS_KEY and OBSERVATORY_SESSION_SECRET are
 * both set, middleware requires a short-lived signed cookie before UI/BFF use.
 * When either is missing, middleware leaves the app open; the server-side Brain
 * API key still never reaches the browser, and Railway remains the upstream auth
 * boundary.
 *
 * Uses Web Crypto only, so the same code runs in the Edge middleware runtime and
 * in Node route handlers.
 */

export const OPERATOR_COOKIE = "brain_operator";

/** Recovery-key sessions are deliberately short and nonrenewable. */
export const SESSION_TTL_SECONDS = 60 * 60 * 12;
export const TRUSTED_SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;
export const TRUSTED_RENEW_WINDOW_SECONDS = 7 * 24 * 60 * 60;
export const TRUSTED_ABSOLUTE_TTL_SECONDS = 365 * 24 * 60 * 60;
export const DEVICE_LINK_TTL_SECONDS = 300;
export const DEVICE_LINK_ORIGIN = "https://brain-seven-puce.vercel.app";

const SESSION_VERSION = "v1";
const encoder = new TextEncoder();

export type SessionConfig = {
  accessKey: string;
  sessionSecret: string;
};

/**
 * Read the operator-auth configuration. Returns null when either half is
 * missing. Callers must treat null as "operator gate disabled / open access",
 * not as "refuse every request".
 */
export function operatorSessionConfig(): SessionConfig | null {
  const accessKey = (process.env.OBSERVATORY_ACCESS_KEY || "").trim();
  const sessionSecret = (process.env.OBSERVATORY_SESSION_SECRET || "").trim();
  if (!accessKey || !sessionSecret) return null;
  return { accessKey, sessionSecret };
}

/**
 * Explicit delegation to the hosting perimeter. This is a deployment contract,
 * NOT authentication inferred from a cookie or a caller-supplied header.
 * Before setting the server-only variable, verify Vercel Authentication covers
 * ALL URLs (including production aliases), with no public exceptions.
 * Keep legacy session verification as the default, including local and preview.
 */
export function hostedOperatorAccess(env: Record<string, string | undefined> = process.env): boolean {
  return env.OBSERVATORY_OPERATOR_AUTHORITY === "vercel-deployment-protection"
    && env.VERCEL === "1"
    && env.VERCEL_ENV === "production";
}

/** A browser's authenticated hosting session must not authorize cross-site mutations. */
export function hostedOperatorOriginAllowed(request: Request): boolean {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return true;
  return request.headers.get("origin") === new URL(request.url).origin;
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

/** Verify a short-lived administrator-issued device link. It is a bearer
 * credential, replayable until expiry; the fragment must never be logged.
 * Domain separation prevents use of a session cookie as a device link. */
export async function deviceLinkMatches(
  config: SessionConfig,
  token: string,
  origin: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  if (origin !== DEVICE_LINK_ORIGIN) return false;
  const match = /^(\d{1,12})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!match) return false;
  const [, rawExpiry, nonce, signature] = match;
  const expiry = Number(rawExpiry);
  if (!Number.isSafeInteger(expiry) || expiry <= nowSeconds || expiry > nowSeconds + DEVICE_LINK_TTL_SECONDS) return false;
  const payload = JSON.stringify(["device-link-v1", origin, rawExpiry, nonce, config.accessKey]);
  const expected = await sign(config.sessionSecret, payload);
  if (timingSafeEqual(expected, signature)) return true;
  // Existing high-entropy operator credentials can authorize enrollment without
  // exporting the independently protected session signing secret. Never enable
  // this path for short or human-chosen credentials.
  if (!/^[A-Za-z0-9_-]{43,}$/.test(config.accessKey)) return false;
  const provisioned = await sign(config.accessKey, JSON.stringify(["device-link-operator-v2", origin, rawExpiry, nonce]));
  return timingSafeEqual(provisioned, signature);
}

/** Mint a signed session; a verified device link can enroll a trusted browser. */
export async function issueSession(
  config: SessionConfig,
  nowSeconds: number = Math.floor(Date.now() / 1000),
  trustedDevice = false
): Promise<{ value: string; maxAge: number }> {
  if (trustedDevice) return issueTrustedSession(config, nowSeconds, nowSeconds);
  const maxAge = SESSION_TTL_SECONDS;
  const expiresAt = nowSeconds + maxAge;
  const payload = `${SESSION_VERSION}:${expiresAt}`;
  const signature = await sign(config.sessionSecret, payload);
  return { value: `${expiresAt}.${signature}`, maxAge };
}

type IssuedSession = { value: string; maxAge: number };
type TrustedClaims = { enrolledAt: number; expiresAt: number };

async function trustedSignature(config: SessionConfig, enrolledAt: number, expiresAt: number): Promise<string> {
  return sign(config.sessionSecret, JSON.stringify(["v2", "trusted-browser", DEVICE_LINK_ORIGIN, config.accessKey, enrolledAt, expiresAt]));
}

async function issueTrustedSession(config: SessionConfig, enrolledAt: number, now: number): Promise<IssuedSession> {
  const expiresAt = Math.min(now + TRUSTED_SESSION_TTL_SECONDS, enrolledAt + TRUSTED_ABSOLUTE_TTL_SECONDS);
  const signature = await trustedSignature(config, enrolledAt, expiresAt);
  return { value: ["v2", enrolledAt, expiresAt, signature].join("."), maxAge: expiresAt - now };
}

async function trustedClaims(config: SessionConfig, value: string, now: number): Promise<TrustedClaims | null> {
  const match = /^v2\.(\d{1,12})\.(\d{1,12})\.([A-Za-z0-9_-]{43})$/.exec(value);
  if (!match) return null;
  const enrolledAt = Number(match[1]);
  const expiresAt = Number(match[2]);
  if (!Number.isSafeInteger(enrolledAt) || !Number.isSafeInteger(expiresAt)
      || enrolledAt > now || expiresAt <= now || expiresAt <= enrolledAt
      || expiresAt > enrolledAt + TRUSTED_ABSOLUTE_TTL_SECONDS
      || expiresAt > now + TRUSTED_SESSION_TTL_SECONDS) return null;
  const expected = await trustedSignature(config, enrolledAt, expiresAt);
  return timingSafeEqual(expected, match[3]) ? { enrolledAt, expiresAt } : null;
}

/** Only an unexpired explicitly trusted grant may renew near idle expiry.
 * Legacy grants lack an authenticated trust marker and cannot be elevated.
 * The absolute enrollment deadline never moves. */
export async function renewTrustedSession(config: SessionConfig, value: string | undefined,
  now = Math.floor(Date.now() / 1000)): Promise<IssuedSession | null> {
  if (!value) return null;
  const claims = await trustedClaims(config, value, now);
  if (!claims || claims.expiresAt - now > TRUSTED_RENEW_WINDOW_SECONDS) return null;
  const renewed = await issueTrustedSession(config, claims.enrolledAt, now);
  return renewed.maxAge > claims.expiresAt - now ? renewed : null;
}

/** Only first-party document navigation renews. Avoid background cookie
 * writes, cross-site requests, mutations and speculative prefetches. */
export function isTrustedRenewalNavigation(method: string, headers: Headers): boolean {
  const site = headers.get("sec-fetch-site");
  return method === "GET" && (site === "same-origin" || site === "none")
    && headers.get("sec-fetch-mode") === "navigate"
    && headers.get("sec-fetch-dest") === "document"
    && !headers.has("next-router-prefetch") && !headers.has("purpose") && !headers.has("sec-purpose");
}

/** Historical memory must never be served through the optional legacy gate. */
export function historicalOperatorRequired(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.BRAIN_SOVEREIGN_MEMORY_SOURCE?.trim() || env.BRAIN_SOVEREIGN_MEMORY_RAW_SHA256?.trim()
    || (env.VERCEL === "1" && env.BRAIN_RUNTIME_MODE?.trim().toLowerCase() === "sovereign"));
}

/** Reject duplicate or ambiguous session cookies at the route boundary. */
export function operatorCookieFromHeader(header: string | null): string | undefined {
  const cookies = (header ?? "").split(";").map(part => part.trim()).filter(part => part.startsWith(OPERATOR_COOKIE + "="));
  return cookies.length === 1 ? cookies[0].slice(OPERATOR_COOKIE.length + 1) : undefined;
}

/** Return true only for a well-formed, correctly signed, unexpired session. */
export async function verifySession(
  config: SessionConfig,
  value: string | undefined,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  if (!value) return false;
  if (value.startsWith("v2.")) return Boolean(await trustedClaims(config, value, nowSeconds));
  const separator = value.lastIndexOf(".");
  if (separator <= 0) return false;

  const rawExpiry = value.slice(0, separator);
  const signature = value.slice(separator + 1);
  if (!/^\d+$/.test(rawExpiry) || !signature) return false;

  const expiresAt = Number(rawExpiry);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= nowSeconds) return false;

  const expected = await sign(config.sessionSecret, `${SESSION_VERSION}:${expiresAt}`);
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
