import { timingSafeEqual } from "node:crypto";
import { continuationEnabled } from "@/lib/continuation-store";
import { executiveFailure } from "@/lib/cognitive-recovery";
import { executeConfiguredExecutive } from "@/lib/executive-store";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 30;
const headers = {"cache-control":"no-store"};
export async function GET(request:Request) {
  const secret = process.env.CRON_SECRET?.trim() ?? "";
  const supplied = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from("Bearer "+secret);
  if (!secret || supplied.length !== expected.length || !timingSafeEqual(supplied,expected)) {
    return Response.json({detail:"unauthorized"},{status:401,headers});
  }
  if (process.env.VERCEL_ENV !== "production" || !continuationEnabled()) {
    return Response.json({detail:"continuation_not_enabled"},{status:503,headers});
  }
  try { return Response.json(await executeConfiguredExecutive("scheduled"),{headers}); }
  catch (error) { return Response.json({detail:"continuation_not_confirmed",...executiveFailure(error)},{status:503,headers}); }
}
