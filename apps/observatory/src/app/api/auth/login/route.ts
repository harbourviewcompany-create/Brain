import {
  OPERATOR_COOKIE,
  accessKeyMatches,
  authorizeMutationOrigin,
  issueSession,
  operatorSessionConfig,
  sessionCookieOptions,
} from "@/lib/operator-session";

import { readBoundedUtf8, declaredBodyTooLarge, BodyLimitError, jsonFailure, MAX_LOGIN_BODY } from "@/lib/bounded-http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type LoginBody = { access_key?: unknown };

export async function POST(request: Request) {
  const rejected = authorizeMutationOrigin(request);
  if (rejected) return rejected;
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

  if (declaredBodyTooLarge(request.headers, MAX_LOGIN_BODY)) return jsonFailure("request_body_too_large", 413);
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") || "")) return jsonFailure("json_content_type_required", 415);
  let body: LoginBody;
  try { body = JSON.parse(await readBoundedUtf8(request.body, MAX_LOGIN_BODY)) as LoginBody; }
  catch (error) { return jsonFailure(error instanceof BodyLimitError ? "request_body_too_large" : "invalid_request_body", error instanceof BodyLimitError ? 413 : 400); }

  const submitted = body && typeof body.access_key === "string" && body.access_key.length <= 4096 ? body.access_key : "";
  if (!submitted || !(await accessKeyMatches(config, submitted))) {
    return Response.json(
      { detail: "invalid_access_key" },
      { status: 401, headers: { "cache-control": "no-store" } }
    );
  }

  const session = await issueSession(config);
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
