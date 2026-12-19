/** Explicit private Blob adapter for the isolated investigation publication
 * candidate. No environment selection or production route is enabled here.
 */
import {get,put} from "@vercel/blob";
import {createHash} from "node:crypto";
import type {CapturePort} from "./anchored-cognitive-execution";
import type {InvestigationStorage} from "./durable-investigations";
const CAP=1048576;
const allowed=/^sovereign\/investigations\/v2\/[a-f0-9]{64}\/[a-f0-9]{64}\/(?:head\.json|(?:versions|segments|artifacts)\/[a-f0-9]{64}\.json)$/;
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

/** Private content-addressed captures use the same immutable namespace. */
export function privateInvestigationCaptures(token:string,rootDigest:string,legacyHead:string):CapturePort{
  if(!/^[a-f0-9]{64}$/.test(rootDigest)||!/^[a-f0-9]{64}$/.test(legacyHead))throw Error("capture_root_invalid");
  const storage=privateInvestigationStorage(token);
  const path=(digest:string)=>{
    if(!/^[a-f0-9]{64}$/.test(digest))throw Error("capture_digest_invalid");
    return `sovereign/investigations/v2/${rootDigest}/${legacyHead}/artifacts/${digest}.json`;
  };
  const valid=(digest:string,bytes:Uint8Array)=>bytes.byteLength>0&&bytes.byteLength<=262144&&createHash("sha256").update(bytes).digest("hex")===digest;
  return {
    async read(digest){
      const stored=await storage.read(path(digest));
      if(!stored)return null;
      const x=stored.value as {schema?:unknown;digest?:unknown;base64?:unknown};
      if(!x||x.schema!=="brain-investigation-artifact-v1"||x.digest!==digest||typeof x.base64!=="string"||x.base64.length>349528)
        throw Error("capture_record_invalid");
      const bytes=Buffer.from(x.base64,"base64");
      if(bytes.toString("base64")!==x.base64||!valid(digest,bytes))throw Error("capture_record_corrupt");
      return bytes;
    },
    async create(digest,bytes){
      if(!valid(digest,bytes))throw Error("capture_bytes_invalid");
      await storage.create(path(digest),{schema:"brain-investigation-artifact-v1",digest,base64:Buffer.from(bytes).toString("base64")});
    }
  };
}
