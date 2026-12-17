import { operatorCookieFromHeader, operatorSessionConfig, verifySession } from "@/lib/operator-session";
import { continuationEnabled } from "@/lib/continuation-store";
import { auditExecutive, executeConfiguredExecutive, readConfiguredExecutive, executiveMode, executiveActivationReadiness } from "@/lib/executive-store";
import { isObjective } from "@/lib/executive-model";
export const dynamic="force-dynamic";
export const runtime="nodejs";
export const maxDuration=30;
const headers={"cache-control":"no-store"};
async function guard(request:Request,readinessOnly=false) {
  const config=operatorSessionConfig();
  if(!config)return Response.json({detail:"operator_auth_not_configured"},{status:503,headers});
  if(!await verifySession(config,operatorCookieFromHeader(request.headers.get("cookie"))))
    return Response.json({detail:"operator_session_required"},{status:401,headers});
  if(!readinessOnly&&(process.env.VERCEL_ENV!=="production"||!continuationEnabled()))return Response.json({detail:"executive_not_enabled"},{status:503,headers});
  return null;
}
export async function GET(request:Request) {
  const params=new URL(request.url).searchParams;
  const denied=await guard(request,params.get("activation")==="1");if(denied)return denied;
  try{
    if(params.get("activation")==="1")return Response.json(executiveActivationReadiness(),{headers});
    if(params.get("audit")==="1"){
      if(executiveMode()!=="legacy")return Response.json({detail:"use_anchored_state_for_current_execution"},{status:409,headers});
      const digest=params.get("anchor_digest"),sequence=params.get("anchor_sequence");
      if((digest===null)!==(sequence===null)|| (digest!==null&&(!/^[a-f0-9]{64}$/.test(digest)||!/^\d+$/.test(sequence??"")||!Number.isSafeInteger(Number(sequence))||Number(sequence)<1)))
        return Response.json({detail:"invalid_independent_anchor"},{status:400,headers});
      const audit=await auditExecutive(digest!==null?{digest,sequence:Number(sequence)}:undefined,16);
      return Response.json(audit,{status:audit.status==="anchor_ahead"||audit.status==="anchor_mismatch"?409:200,headers});
    }
    return Response.json(await readConfiguredExecutive(),{headers});
  }
  catch{return Response.json({detail:"executive_history_unverified"},{status:503,headers});}
}
export async function POST(request:Request) {
  const denied=await guard(request);if(denied)return denied;
  if(request.headers.get("origin")!==new URL(request.url).origin)return Response.json({detail:"origin_required"},{status:403,headers});
  let objective:unknown,taskId:unknown;
  let nextCycle=false;
  try{
    const reader=request.body?.getReader();if(!reader)throw Error("missing body");
    const chunks:Uint8Array[]=[];let size=0;
    try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>512){await reader.cancel();throw Error("size");}chunks.push(value);}}
    finally{reader.releaseLock();}
    const value=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks)));
    if(!value||typeof value!=="object"||Array.isArray(value)||Object.keys(value).some(k=>!["objective","next_cycle","task_id"].includes(k)))throw Error("invalid");
    objective=value.objective;nextCycle=value.next_cycle===true;taskId=value.task_id;
  }catch{return Response.json({detail:"invalid_investigation"},{status:400,headers});}
  try{
    const mode=executiveMode();
    if(mode==="legacy"?(taskId!==undefined||(nextCycle?objective!==undefined:!isObjective(objective))):
      (!nextCycle||objective!==undefined||(taskId!==undefined&&(typeof taskId!=="string"||!/^[a-f0-9]{64}$/.test(taskId)))))
      return Response.json({detail:"unsupported_investigation"},{status:400,headers});
    return Response.json(await executeConfiguredExecutive("operator",isObjective(objective)?objective:undefined,typeof taskId==="string"?taskId:undefined),{headers});
  }catch{return Response.json({detail:"executive_commit_unconfirmed_retry"},{status:503,headers});}
}
