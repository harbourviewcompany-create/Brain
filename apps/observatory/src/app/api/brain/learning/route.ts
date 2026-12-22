import {randomUUID} from "node:crypto";
import {hostedOperatorAccess,operatorCookieFromHeader,operatorSessionConfig,verifySession} from "@/lib/operator-session";
import {readLearning,publishLearning} from "@/lib/learning-store";
export const dynamic="force-dynamic";
export const runtime="nodejs";
export const maxDuration=30;
const headers={"cache-control":"no-store"};
function failure(error:unknown,operation:"read"|"publish"){
  const code=error instanceof Error?error.message:"";
  const category=code==="learning_not_enabled"||code==="learning_authority_unconfigured"||code==="learning_authority_invalid"||code==="learning_historical_authority_invalid"?"configuration":
    code==="learning_root_unselected"||code==="learning_root_unverified"?"checkpoint":
    code==="learning_envelope_invalid"||code==="learning_envelope_mismatch"||code==="learning_replay_mismatch"||code==="learning_journal_invalid"||code==="learning_historical_anchor_ahead"||code==="learning_historical_anchor_mismatch"?"journal_verification":
    code==="learning_read_failed"||code==="learning_readback_unavailable"||code==="learning_commit_unconfirmed"||code==="learning_commit_conflict_or_unconfirmed"||code==="learning_readback_mismatch"?"storage_or_publication":"unclassified";
  const requestId=randomUUID();
  console.warn("brain_learning_failure",{operation,category,requestId});
  return requestId;
}
async function authorized(request:Request){
  if(hostedOperatorAccess())return true;
  const config=operatorSessionConfig();
  return !!config&&await verifySession(config,operatorCookieFromHeader(request.headers.get("cookie")));
}
async function body(request:Request):Promise<unknown>{
  if(!request.body)throw Error("missing_learning_input");
  const reader=request.body.getReader(),chunks:Uint8Array[]=[];let size=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>1048576){await reader.cancel();throw Error("learning_input_limit");}chunks.push(value);}}finally{reader.releaseLock();}
  return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks)));
}
export async function GET(request:Request){
  if(!(await authorized(request)))return Response.json({detail:"operator_session_required"},{status:401,headers});
  try{return Response.json({status:"verified_learning",journal:await readLearning()},{headers});}
  catch(error){return Response.json({detail:"learning_unavailable",request_id:failure(error,"read")},{status:503,headers});}
}
export async function POST(request:Request){
  if(!(await authorized(request)))return Response.json({detail:"operator_session_required"},{status:401,headers});
  if(request.headers.get("origin")!==new URL(request.url).origin)return Response.json({detail:"origin_rejected"},{status:403,headers});
  if(request.headers.get("content-type")?.split(";")[0].trim()!=="application/json")return Response.json({detail:"unsupported_content_type"},{status:415,headers});
  if(process.env.VERCEL_ENV!=="production"||process.env.BRAIN_LEARNING_MODE!=="enabled")return Response.json({detail:"learning_not_enabled"},{status:503,headers});
  try{return Response.json(await publishLearning(await body(request)),{headers});}
  catch(error){return Response.json({detail:"learning_not_confirmed",request_id:failure(error,"publish")},{status:409,headers});}
}
