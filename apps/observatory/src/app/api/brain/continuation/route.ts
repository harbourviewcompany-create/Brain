import { hostedOperatorAccess, operatorCookieFromHeader, operatorSessionConfig, verifySession } from "@/lib/operator-session";
import { continuationEnabled, readContinuation, readOperatorCommands, readOperatorArchive } from "@/lib/continuation-store";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
const headers = {"cache-control":"no-store"};
export async function GET(request:Request) {
  if (!hostedOperatorAccess()) {
    const config = operatorSessionConfig();
    if (!config) return Response.json({detail:"operator_auth_not_configured"},{status:503,headers});
    if (!(await verifySession(config,operatorCookieFromHeader(request.headers.get("cookie"))))) {
      return Response.json({detail:"operator_session_required"},{status:401,headers});
    }
  }
  if (!continuationEnabled()) return Response.json({detail:"continuation_not_enabled"},{status:503,headers});
  try {
    const cursor = new URL(request.url).searchParams.get("command_archive");
    if(cursor!==null) return Response.json({status:"verified_command_archive",...await readOperatorArchive(cursor)},{headers});
    const [journal, commands] = await Promise.all([readContinuation(),readOperatorCommands()]);
    return Response.json({status:"verified_continuation",base_tick:journal.baseTick,completed_cycles:journal.cycles.length,
      latest_cycle:journal.cycles.at(-1) ?? null,events:journal.cycles,operator_commands:commands.total,previous_command_archive:commands.previousArchive,latest_operator_command:commands.events.at(-1) ?? null,continuous_daemon:false},{headers});
  } catch { return Response.json({detail:"continuation_unverified"},{status:503,headers}); }
}
