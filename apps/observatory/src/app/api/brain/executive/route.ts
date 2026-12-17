import { operatorCookieFromHeader, operatorSessionConfig, verifySession } from "@/lib/operator-session";
import { continuationEnabled } from "@/lib/continuation-store";
import { auditExecutive, executeExecutive, readExecutive } from "@/lib/executive-store";
import { isObjective } from "@/lib/executive-model";
export const dynamic="force-dynamic";
export const runtime="nodejs";
export const maxDuration=30;
const headers={"cache-control":"no-store"};
async function guard(request:Request) {
  const config=operatorSessionConfig();
  if(!config)return Response.json({detail:"operator_auth_not_configured"},{status:503,headers});
  if(!await verifySession(config,operatorCookieFromHeader(request.headers.get("cookie"))))
    return Response.json({detail:"operator_session_required"},{status:401,headers});
  if(process.env.VERCEL_ENV!=="production"||!continuationEnabled())return Response.json({detail:"executive_not_enabled"},{status:503,headers});
  return null;
}
export async function GET(request:Request) {
  const denied=await guard(request);if(denied)return denied;
  try{
    const params=new URL(request.url).searchParams;
    if(params.get("audit")==="1"){
      const digest=params.get("anchor_digest"),sequence=params.get("anchor_sequence");
      if((digest===null)!==(sequence===null)|| (digest!==null&&(!/^[a-f0-9]{64}$/.test(digest)||!/^\d+$/.test(sequence??"")||!Number.isSafeInteger(Number(sequence))||Number(sequence)<1)))
        return Response.json({detail:"invalid_independent_anchor"},{status:400,headers});
      const audit=await auditExecutive(digest!==null?{digest,sequence:Number(sequence)}:undefined,16);
      return Response.json(audit,{status:audit.status==="anchor_ahead"||audit.status==="anchor_mismatch"?409:200,headers});
    }
    return Response.json(await readExecutive(),{headers});
  }
  catch{return Response.json({detail:"executive_history_unverified"},{status:503,headers});}
}
export async function POST(request:Request) {
  const denied=await guard(request);if(denied)return denied;
  if(request.headers.get("origin")!==new URL(request.url).origin)return Response.json({detail:"origin_required"},{status:403,headers});
  let objective:unknown;
  let nextCycle=false;
  try{const body=await request.text();if(Buffer.byteLength(body)>512)throw Error("size");const value=JSON.parse(body);objective=value.objective;nextCycle=value.next_cycle===true;}catch{return Response.json({detail:"invalid_investigation"},{status:400,headers});}
  if(nextCycle?objective!==undefined:!isObjective(objective))return Response.json({detail:"unsupported_investigation"},{status:400,headers});
  try{return Response.json(await executeExecutive("operator",isObjective(objective)?objective:undefined),{headers});}
  catch{return Response.json({detail:"executive_commit_unconfirmed_retry"},{status:503,headers});}
}
