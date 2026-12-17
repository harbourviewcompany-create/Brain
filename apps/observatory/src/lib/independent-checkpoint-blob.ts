/** Deploy ONLY in independently controlled checkpoint service. A separate
 * private Blob store and credentials are required, never the writer's token.
 * A genesis checkpoint must be explicitly provisioned; missing means HOLD.
 */
import {get,put} from "@vercel/blob";
import type {CheckpointRepository} from "./independent-checkpoint-service";
import type {InvestigationAnchor} from "./durable-investigations";
const hex=(v:unknown):v is string=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
const CAP=4096;
export function independentBlobCheckpointRepository(token:string,rootDigest:string,legacyHead:string):CheckpointRepository{
  if(!token.trim()||token===process.env.BLOB_READ_WRITE_TOKEN?.trim()||!hex(rootDigest)||!hex(legacyHead))
    throw Error("independent_checkpoint_store_configuration_invalid");
  const path=`brain-independent-checkpoints/v1/${rootDigest}/${legacyHead}/head.json`;
  function value(anchor:InvestigationAnchor){
    return {schema:"brain-independent-checkpoint-head-v1",rootDigest,legacyHead,sequence:anchor.sequence,digest:anchor.digest};
  }
  async function read(){
    const result=await get(path,{access:"private",useCache:false,token});
    if(!result)return null;
    if(result.statusCode!==200||!result.stream||!result.blob.etag||result.blob.pathname!==path)throw Error("independent_checkpoint_read_invalid");
    const reader=result.stream.getReader(),chunks:Uint8Array[]=[];let size=0;
    try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;
      if(size>CAP){await reader.cancel();throw Error("independent_checkpoint_size_limit");}chunks.push(value);}}
    finally{reader.releaseLock();}
    const x=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks)));
    if(!x||Object.keys(x).sort().join("|")!=="digest|legacyHead|rootDigest|schema|sequence"||
      x.schema!=="brain-independent-checkpoint-head-v1"||x.rootDigest!==rootDigest||x.legacyHead!==legacyHead||
      !Number.isSafeInteger(x.sequence)||x.sequence<0||!hex(x.digest)||(x.sequence===0&&x.digest!==legacyHead))
      throw Error("independent_checkpoint_record_invalid");
    return {anchor:{sequence:x.sequence,digest:x.digest} as InvestigationAnchor,etag:result.blob.etag};
  }
  return {
    async read(){return (await read())?.anchor??null;},
    async compareAndSet(expected,next){
      const prior=await read();
      if(!prior||prior.anchor.sequence!==expected.sequence||prior.anchor.digest!==expected.digest||
        !Number.isSafeInteger(next.sequence)||next.sequence<=expected.sequence||!hex(next.digest))return false;
      try{await put(path,JSON.stringify(value(next)),{access:"private",addRandomSuffix:false,allowOverwrite:true,
        ifMatch:prior.etag,contentType:"application/json",token});}catch{/* reconcile uncertain write */}
      const observed=await read();
      return observed?.anchor.sequence===next.sequence&&observed.anchor.digest===next.digest;
    }
  };
}
