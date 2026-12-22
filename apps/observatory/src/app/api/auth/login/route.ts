import {
  OPERATOR_COOKIE,
  hostedOperatorAccess,
  accessKeyMatches,
  deviceLinkMatches,
  issueSession,
  operatorSessionConfig,
  sessionCookieOptions,
} from "@/lib/operator-session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type LoginBody = { access_key?: unknown; device_link?: unknown };

export async function POST(request: Request) {
  if (hostedOperatorAccess()) return Response.json(
    { detail: "operator_login_managed_by_host" },
    { status: 404, headers: { "cache-control": "no-store" } }
  );
  const config = operatorSessionConfig();
  if (!config) {
    return Response.json(
      {
        detail: "operator_auth_not_configured",
        fix: "Set OBSERVATORY_ACCESS_KEY and OBSERVATORY_SESSION_SECRET on the deployment, then redeploy.",
      },
      { status: 503, headers: { "cache-control": "no-store" } }
    );
  }

  let body: LoginBody;
  try {
    body = (await request.json()) as LoginBody;
  } catch {
    return Response.json(
      { detail: "invalid_request_body" },
      { status: 400, headers: { "cache-control": "no-store" } }
    );
  }

  if (!body || typeof body !== "object") {
    return Response.json({ detail: "invalid_request_body" }, { status: 400, headers: { "cache-control": "no-store" } });
  }
  const link = typeof body.device_link === "string" ? body.device_link : "";
  const submitted = typeof body.access_key === "string" ? body.access_key : "";
  const origin = new URL(request.url).origin;
  const trusted = Boolean(link) && request.headers.get("origin") === origin && await deviceLinkMatches(config, link, origin);
  if (link ? !trusted : (!submitted || !(await accessKeyMatches(config, submitted)))) {
    return Response.json(
      { detail: "invalid_access_key" },
      { status: 401, headers: { "cache-control": "no-store" } }
    );
  }

  const session = await issueSession(config, undefined, trusted);
  const response = Response.json(
    { status: "ok", expires_in: session.maxAge },
    { headers: { "cache-control": "no-store" } }
  );
  const options = sessionCookieOptions(session.maxAge);
  response.headers.append(
    "set-cookie",
    [
      `${OPERATOR_COOKIE}=${session.value}`,
      `Path=${options.path}`,
      `Max-Age=${options.maxAge}`,
      "HttpOnly",
      `SameSite=${options.sameSite === "lax" ? "Lax" : "Strict"}`,
      options.secure ? "Secure" : "",
    ]
      .filter(Boolean)
      .join("; ")
  );
  return response;
}
