import { proxyToBrain } from "@/lib/brain-upstream";
import { authorizeOperatorRequest, authorizeMutationOrigin } from "@/lib/operator-session";
import { readBoundedUtf8, declaredBodyTooLarge, BodyLimitError, jsonFailure, MAX_OPERATOR_BODY } from "@/lib/bounded-http";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ path: string[] }> };

async function handle(request: Request, context: Ctx) {
  const denied = await authorizeOperatorRequest(request);
  if (denied) return denied;
  if (request.method !== "GET" && request.method !== "HEAD") {
    const rejected = authorizeMutationOrigin(request);
    if (rejected) return rejected;
  }
  const { path } = await context.params;
  const segments = Array.isArray(path) ? path : [path];
  const url = new URL(request.url);
  let body: string | null = null;
  if (request.method !== "GET" && request.method !== "HEAD") {
    if (declaredBodyTooLarge(request.headers, MAX_OPERATOR_BODY)) return jsonFailure("request_body_too_large", 413);
    try { body = await readBoundedUtf8(request.body, MAX_OPERATOR_BODY); }
    catch (error) { return jsonFailure(error instanceof BodyLimitError ? "request_body_too_large" : "invalid_request_body", error instanceof BodyLimitError ? 413 : 400); }
    if (body && !/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") || "")) {
      return jsonFailure("json_content_type_required", 415);
    }
  }

  return proxyToBrain(segments, {
    method: request.method,
    headers: request.headers,
    body,
    search: url.search,
    signal: request.signal,
  });
}

export async function GET(request: Request, context: Ctx) {
  return handle(request, context);
}

export async function POST(request: Request, context: Ctx) {
  return handle(request, context);
}

export async function PUT(request: Request, context: Ctx) {
  return handle(request, context);
}

export async function PATCH(request: Request, context: Ctx) {
  return handle(request, context);
}

export async function DELETE(request: Request, context: Ctx) {
  return handle(request, context);
}

export async function OPTIONS() {
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      "access-control-allow-headers": "content-type",
    },
  });
}
