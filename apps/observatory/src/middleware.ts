import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import {
  readOperatorCookie,
  operatorSessionConfig,
  operatorAuthorizationStatus,
} from "@/lib/operator-session";

/** Require operator authentication. Cron is separately bearer-authenticated by its route. */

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
  const response = NextResponse.redirect(login);
  response.headers.set("cache-control", "no-store");
  return response;
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (isPublic(pathname) || pathname === "/api/cron/think") return NextResponse.next();

  const config = operatorSessionConfig();
  // Match the independent API route boundary: duplicate cookie names fail closed.
  const cookie = readOperatorCookie(request.headers);
  const access = await operatorAuthorizationStatus(config, cookie);
  if (access === 503) return unauthorized(request, "operator_auth_not_configured", 503);
  if (access !== 200) return unauthorized(request, "operator_session_required", 401);

  const response = NextResponse.next();
  response.headers.set("cache-control", "private, no-store");
  return response;
}

export const config = {
  matcher: [
    /*
     * Guard everything except Next.js build
     * output and static assets. Listing exclusions rather than inclusions means
     * a route added later is protected by default instead of being silently exposed.
     */
    "/((?!_next/static|_next/image|favicon.ico|robots.txt).*)",
  ],
};
