import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import {
  historicalOperatorRequired,
  hostedOperatorAccess,
  hostedOperatorOriginAllowed,
  operatorCookieFromHeader,
  operatorSessionConfig,
  verifySession,
  OPERATOR_COOKIE,
  renewTrustedSession,
  isTrustedRenewalNavigation,
  sessionCookieOptions,
} from "@/lib/operator-session";

/**
 * Optional operator gate in front of the Observatory UI and BFF.
 *
 * When OBSERVATORY_ACCESS_KEY and OBSERVATORY_SESSION_SECRET are both set,
 * every non-public route requires a valid signed session cookie.
 *
 * When either is missing, the deployment is intentionally open: the Brain API
 * key still never leaves the server-side BFF, and upstream Railway auth remains
 * the production boundary. Do not treat "unconfigured" as fail-closed — that
 * locked the control plane after #157 merged without Vercel secrets.
 */

const PUBLIC_PATHS = new Set(["/login", "/api/auth/login", "/api/auth/logout"]);

function isPublic(pathname: string): boolean {
  return PUBLIC_PATHS.has(pathname);
}

function isApiPath(pathname: string): boolean {
  return pathname.startsWith("/api/");
}

function unauthorized(request: NextRequest, reason: string, status: number): NextResponse {
  const { pathname, search } = request.nextUrl;

  if (isApiPath(pathname)) {
    return NextResponse.json(
      { detail: reason },
      { status, headers: { "cache-control": "no-store" } }
    );
  }

  const login = request.nextUrl.clone();
  login.pathname = "/login";
  login.search = "";
  login.searchParams.set("reason", reason);
  if (pathname !== "/") login.searchParams.set("next", `${pathname}${search}`);
  return NextResponse.redirect(login);
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  // The scheduled worker uses its independent CRON_SECRET at the route boundary.
  if (pathname === "/api/cron/continuation") return NextResponse.next();
  if (hostedOperatorAccess()) {
    // Vercel has already authenticated the visitor under the all-deployments policy.
    // Do not issue or require a second, expiring operator cookie.
    if (pathname === "/login") return NextResponse.redirect(new URL("/", request.url));
    if (!hostedOperatorOriginAllowed(request)) {
      return NextResponse.json({ detail: "origin_required" }, { status: 403, headers: { "cache-control": "no-store" } });
    }
    const response = NextResponse.next();
    response.headers.set("cache-control", "private, no-store");
    return response;
  }
  if (isPublic(pathname)) return NextResponse.next();

  const config = operatorSessionConfig();
  if (!config) {
    if (historicalOperatorRequired()) return unauthorized(request, "operator_auth_not_configured", 503);
    // Preserve the legacy unconfigured diagnostic UI without exposing historical memory.
    return NextResponse.next();
  }

  const cookie = operatorCookieFromHeader(request.headers.get("cookie"));
  if (!(await verifySession(config, cookie))) {
    return unauthorized(request, "operator_session_required", 401);
  }

  const response = NextResponse.next();
  if (!isApiPath(pathname) && isTrustedRenewalNavigation(request.method, request.headers)) {
    const renewed = await renewTrustedSession(config, cookie);
    if (renewed) {
      response.cookies.set(OPERATOR_COOKIE, renewed.value, sessionCookieOptions(renewed.maxAge));
      response.headers.set("cache-control", "private, no-store");
    }
  }
  return response;
}

export const config = {
  matcher: [
    /*
     * When operator auth is configured, guard everything except Next.js build
     * output and static assets. Listing exclusions rather than inclusions means
     * a route added later is protected by default instead of being silently exposed.
     */
    "/((?!_next/static|_next/image|favicon.ico|robots.txt).*)",
  ],
};
