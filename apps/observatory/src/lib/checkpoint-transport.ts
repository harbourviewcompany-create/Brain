/** Authenticated transport for a separately hosted checkpoint service.
 * Endpoint and bearer credential are trusted server configuration, never
 * supplied by an operator request. No production endpoint is registered here.
 */
import type {CheckpointPort,SignedCheckpoint} from "./anchored-cognitive-execution";
import type {InvestigationAnchor} from "./durable-investigations";
const CAP=16384;
const headers={"cache-control":"no-store","content-type":"application/json"};
const obj=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==="object"&&!Array.isArray(v);
async function readBounded(body:ReadableStream<Uint8Array>|null){
  if(!body)throw Error("checkpoint_body_missing");
  const reader=body.getReader(),chunks:Uint8Array[]=[];let size=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;
    size+=value.byteLength;if(size>CAP){await reader.cancel();throw Error("checkpoint_body_too_large");}chunks.push(value);}}
  finally{reader.releaseLock();}
  return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks))) as unknown;
}
export function remoteCheckpointPort(endpoint:string,credential:string,fetcher:typeof fetch=fetch):CheckpointPort{
  const url=new URL(endpoint);
  if(url.protocol!=="https:"||url.username||url.password||url.search||url.hash||!credential.trim())
    throw Error("checkpoint_transport_configuration_invalid");
  async function request(method:"GET"|"POST",body?:unknown){
    const encoded=body===undefined?undefined:JSON.stringify(body);
    if(encoded&&Buffer.byteLength(encoded)>CAP)throw Error("checkpoint_body_too_large");
    const response=await fetcher(url,{method,headers:{...headers,authorization:"Bearer "+credential},
      body:encoded,redirect:"error",cache:"no-store",signal:AbortSignal.timeout(10000)});
    if(!response.ok)throw Error("checkpoint_service_unavailable");
    return readBounded(response.body);
  }
  return {read:()=>request("GET"),async advance(expected,candidate){
    const response=await request("POST",{expected,candidate});
    if(!obj(response)||response.status!=="advanced")throw Error("checkpoint_service_unconfirmed");
  }};
}
export function independentCheckpointHandler(service:CheckpointPort,authorize:(request:Request)=>Promise<boolean>|boolean){
  return async (request:Request)=>{
    try{
      if(!await authorize(request))return Response.json({detail:"unauthorized"},{status:401,headers});
      if(request.method==="GET")return Response.json(await service.read(),{headers});
      if(request.method!=="POST")return Response.json({detail:"method_not_allowed"},{status:405,headers});
      const body=await readBounded(request.body);
      if(!obj(body)||Object.keys(body).sort().join("|")!=="candidate|expected"||!obj(body.candidate)||
        Object.keys(body.candidate).sort().join("|")!=="digest|sequence"||!obj(body.expected))
        return Response.json({detail:"invalid_request"},{status:400,headers});
      await service.advance(body.expected as unknown as SignedCheckpoint,body.candidate as unknown as InvestigationAnchor);
      return Response.json({status:"advanced"},{headers});
    }catch{return Response.json({detail:"checkpoint_unavailable_or_conflict"},{status:503,headers});}
  };
}
