import { flushPersistence, status, tick } from "@/lib/sovereign-brain";
import { cronAuthorizationStatus } from "@/lib/operator-session";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function GET(request: Request) {
  const access = cronAuthorizationStatus(process.env.CRON_SECRET, request.headers.get("authorization"));
  if (access !== 200) {
    return Response.json({ detail: access === 503 ? "cron_auth_not_configured" : "unauthorized" }, { status: access });
  }
  const url = new URL(request.url);
  const n = Math.min(8, Math.max(1, Number(url.searchParams.get("n") || 4)));
  const result = tick(n);
  await flushPersistence();
  return Response.json(
    { ok: true, ...result, status: status() },
    { headers: { "cache-control": "no-store" } },
  );
}

export async function POST(request: Request) {
  return GET(request);
}
