import {operatorCookieFromHeader,operatorSessionConfig,verifySession} from "@/lib/operator-session";
import {readLearning,publishLearning} from "@/lib/learning-store";
export const dynamic="force-dynamic";
export const runtime="nodejs";
export const maxDuration=30;
const headers={"cache-control":"no-store"};
async function authorized(request:Request){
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
  catch{return Response.json({detail:"learning_unavailable"},{status:503,headers});}
}
export async function POST(request:Request){
  if(!(await authorized(request)))return Response.json({detail:"operator_session_required"},{status:401,headers});
  if(request.headers.get("origin")!==new URL(request.url).origin)return Response.json({detail:"origin_rejected"},{status:403,headers});
  if(request.headers.get("content-type")?.split(";")[0].trim()!=="application/json")return Response.json({detail:"unsupported_content_type"},{status:415,headers});
  if(process.env.VERCEL_ENV!=="production"||process.env.BRAIN_LEARNING_MODE!=="enabled")return Response.json({detail:"learning_not_enabled"},{status:503,headers});
  try{return Response.json(await publishLearning(await body(request)),{headers});}
  catch{return Response.json({detail:"learning_not_confirmed"},{status:409,headers});}
}
