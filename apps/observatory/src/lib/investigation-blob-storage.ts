/** Explicit private Blob adapter for the isolated investigation publication
 * candidate. No environment selection or production route is enabled here.
 */
import {get,put} from "@vercel/blob";
import type {InvestigationStorage} from "./durable-investigations";
const CAP=1048576;
const allowed=/^sovereign\/investigations\/v2\/[a-f0-9]{64}\/[a-f0-9]{64}\/(?:head\.json|(?:versions|segments)\/[a-f0-9]{64}\.json)$/;
function assertPath(path:string){if(!allowed.test(path))throw Error("investigation_storage_path_invalid");}
function body(value:unknown){
  const encoded=JSON.stringify(value);
  if(typeof encoded!=="string"||Buffer.byteLength(encoded)>CAP)throw Error("investigation_object_size_limit");
  return encoded;
}
export function privateInvestigationStorage(token:string):InvestigationStorage{
  if(!token.trim())throw Error("investigation_storage_unconfigured");
  return {
    async read(path){
      assertPath(path);
      const result=await get(path,{access:"private",useCache:false,token});
      if(!result)return null;
      if(result.statusCode!==200||!result.stream||!result.blob.etag||result.blob.pathname!==path)throw Error("investigation_storage_read_invalid");
      const reader=result.stream.getReader(),chunks:Uint8Array[]=[];let size=0;
      try{while(true){const {done,value}=await reader.read();if(done)break;
        size+=value.byteLength;if(size>CAP){await reader.cancel();throw Error("investigation_object_size_limit");}chunks.push(value);}}
      finally{reader.releaseLock();}
      return {value:JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks))),etag:result.blob.etag};
    },
    async create(path,value){
      assertPath(path);
      if(path.endsWith("/head.json"))throw Error("investigation_storage_path_invalid");
      await put(path,body(value),{access:"private",addRandomSuffix:false,allowOverwrite:false,contentType:"application/json",token});
    },
    async publish(path,value,etag){
      assertPath(path);
      if(!path.endsWith("/head.json")||(etag!==null&&!etag))throw Error("investigation_storage_path_invalid");
      await put(path,body(value),{access:"private",addRandomSuffix:false,contentType:"application/json",token,
        ...(etag===null?{allowOverwrite:false}:{allowOverwrite:true,ifMatch:etag})});
    }
  };
}
