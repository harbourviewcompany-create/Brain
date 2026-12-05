import { runtimeAuthority } from "@/lib/brain-upstream";
import { cronAuthorizationStatus } from "@/lib/operator-session";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function GET(request: Request) {
  const access = cronAuthorizationStatus(process.env.CRON_SECRET, request.headers.get("authorization"));
  if (access !== 200) {
    return Response.json({ detail: access === 503 ? "cron_auth_not_configured" : "unauthorized" }, { status: access });
  }
  // The legacy scheduler must not create a second writer or bypass hydration.
  // The Python scheduler is separately governed; neither is activated here.
  const authority = runtimeAuthority();
  return Response.json(
    { detail: "cognition_scheduler_hold", runtime_authority: authority.kind },
    { status: 503, headers: { "cache-control": "no-store" } },
  );
}

export async function POST(request: Request) {
  return GET(request);
}
