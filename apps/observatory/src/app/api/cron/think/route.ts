import { flushPersistence, status, tick } from "@/lib/sovereign-brain";
import { isolatedKernelAllowed } from "@/lib/historical-memory";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function GET(request: Request) {
  const secret = (process.env.CRON_SECRET || "").trim();
  if (secret) {
    const auth = request.headers.get("authorization") || "";
    if (auth !== `Bearer ${secret}`) {
      return Response.json({ detail: "unauthorized" }, { status: 401 });
    }
  }
  if (!isolatedKernelAllowed(process.env)) return Response.json({ detail: "historical_memory_write_hold" }, { status: 503, headers: { "cache-control": "no-store" } });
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
