/** Private checkpoint receipt: read-only, no files or raw records emitted.
 * Run only with existing authorized runtime identity, never provision or export
 * secrets for this script. The self-test uses synthetic storage only.
 */
async function readSelectedCheckpoint({selection,path,list,get,verifyBytes,audit}) {
  if(!selection||selection.source!=="blob"||!/^[a-f0-9]{64}$/.test(selection.rawSha256??"")||
    !/^[a-f0-9]{64}$/.test(selection.sha256??"")||
    path!==`sovereign/recovery-checkpoints/sha256-${selection.rawSha256}.json`)throw Error("selected_checkpoint_required");
  const cap=1048576;
  const listing=await list({prefix:path,limit:10});
  const hits=listing.blobs.filter(x=>x.pathname===path);
  if(listing.hasMore!==false||hits.length!==1||!Number.isSafeInteger(hits[0].size)||hits[0].size<1||hits[0].size>cap)throw Error("checkpoint_listing_invalid");
  const size=hits[0].size;
  async function readOnce(){
    const result=await get(path,{access:"private",useCache:false});
    if(!result||result.statusCode!==200||!result.stream||result.blob?.pathname!==path)throw Error("checkpoint_read_invalid");
    const reader=result.stream.getReader();const bytes=new Uint8Array(size);let offset=0;
    try{
      while(true){
        const {done,value}=await reader.read();if(done)break;
        if(!(value instanceof Uint8Array)||offset+value.byteLength>size){await reader.cancel();throw Error("checkpoint_size_mismatch");}
        bytes.set(value,offset);offset+=value.byteLength;
      }
    }finally{reader.releaseLock();}
    if(offset!==size)throw Error("checkpoint_size_mismatch");
    const payload=verifyBytes(bytes,selection);
    if(!payload)throw Error("checkpoint_digest_or_schema_mismatch");
    return {bytes,payload};
  }
  const first=await readOnce(),second=await readOnce();
  if(first.bytes.some((v,i)=>v!==second.bytes[i]))throw Error("checkpoint_repeat_read_mismatch");
  return {format:"brain-selected-checkpoint-audit-v1",rawDigestMatches:true,canonicalDigestMatches:true,repeatReadIdentical:true,bytes:size,ticks:first.payload.ticks,processed:first.payload.processed,semanticAudit:audit(first.payload),limitations:["Digest agreement confirms the selected checkpoint, not complete lifetime history or factual truth.","No source, journal or production state was modified."]};
}

async function testSelectedCheckpoint(){
  const check=(x,m)=>{if(!x)throw Error("self_test:"+m);};
  const raw="a".repeat(64),selection={source:"blob",rawSha256:raw,sha256:"b".repeat(64)},path=`sovereign/recovery-checkpoints/sha256-${raw}.json`;
  const bytes=new Uint8Array([1,2,3]);let reads=0,cacheBypassed=true,cancelled=0;
  const stream=values=>({getReader(){let i=0;return {async read(){return i<values.length?{done:false,value:values[i++]}:{done:true};},async cancel(){cancelled++;},releaseLock(){}};}});
  const list=async()=>({hasMore:false,blobs:[{pathname:path,size:3}]});
  const get=async(p,o)=>{reads++;cacheBypassed&&=p===path&&o.access==="private"&&o.useCache===false;return {statusCode:200,blob:{pathname:path},stream:stream([bytes])};};
  const verifyBytes=(b,s)=>b.length===3&&b.every((x,i)=>x===bytes[i])&&s===selection?{ticks:48,processed:12}:null;
  const audit=()=>({counts:{beliefs:1}});
  const opts={selection,path,list,get,verifyBytes,audit};
  const a=await readSelectedCheckpoint(opts);
  check(a.repeatReadIdentical&&a.rawDigestMatches&&reads===2&&cacheBypassed&&a.ticks===48,"verified_double_read");
  const fails=async(o,msg)=>{let reason;try{await readSelectedCheckpoint({...opts,...o});}catch(e){reason=e.message;}check(reason===msg,`${msg}:${reason}`);};
  await fails({path:"sovereign/snapshot-live.json"},"selected_checkpoint_required");
  await fails({list:async()=>({hasMore:true,blobs:[{pathname:path,size:3}]})},"checkpoint_listing_invalid");
  await fails({list:async()=>({hasMore:false,blobs:[{pathname:path,size:3},{pathname:path,size:3}]})},"checkpoint_listing_invalid");
  await fails({list:async()=>({hasMore:false,blobs:[{pathname:path,size:1048577}]})},"checkpoint_listing_invalid");
  await fails({get:async()=>({statusCode:200,blob:{pathname:"other"},stream:stream([bytes])})},"checkpoint_read_invalid");
  await fails({get:async()=>({statusCode:200,blob:{pathname:path},stream:stream([new Uint8Array([1,2,3,4])])})},"checkpoint_size_mismatch");
  check(cancelled===1,"oversized_stream_cancelled");
  await fails({get:async()=>({statusCode:200,blob:{pathname:path},stream:stream([new Uint8Array([1,2])])})},"checkpoint_size_mismatch");
  await fails({verifyBytes:()=>null},"checkpoint_digest_or_schema_mismatch");
  let n=0;
  await fails({verifyBytes:()=>({ticks:48}),get:async()=>({statusCode:200,blob:{pathname:path},stream:stream([new Uint8Array([1,2,++n])])})},"checkpoint_repeat_read_mismatch");
  return {status:"passed",assertionGroups:11};
}

if (process.argv.length===3&&process.argv[2]==="--self-test") {
  console.log(JSON.stringify(await testSelectedCheckpoint()));
} else if (process.argv.length===2) {
  try {
    const [{list,get},{readFileSync},{default:ts},{auditHistoricalSemantics}]=await Promise.all([
      import("@vercel/blob"),import("node:fs"),import("typescript"),import("./audit-historical-semantics.mjs")]);
    const src=readFileSync(new URL("../src/lib/historical-memory.ts",import.meta.url),"utf8");
    const compiled=ts.transpileModule(src,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
    const {historicalSelection,historicalCheckpointPath,verifyCheckpointBytes}=await import("data:text/javascript;base64,"+Buffer.from(compiled).toString("base64"));
    const selection=historicalSelection(process.env), token=process.env.BLOB_READ_WRITE_TOKEN?.trim();
    if(!selection||!token)throw Error("selected_checkpoint_identity_unavailable");
    const receipt=await readSelectedCheckpoint({selection,path:historicalCheckpointPath(selection),
      list:o=>list({...o,token}),get:(p,o)=>get(p,{...o,token}),verifyBytes:verifyCheckpointBytes,audit:auditHistoricalSemantics});
    console.log(JSON.stringify(receipt,null,2));
  }catch{console.error("Selected checkpoint audit refused or unavailable. No credentials, paths, digests or memory content emitted.");process.exitCode=1;}
} else {console.error("Usage: node scripts/audit-selected-checkpoint.mjs [--self-test]");process.exitCode=1;}
