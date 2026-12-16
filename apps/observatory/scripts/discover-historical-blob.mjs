/** Read-only discovery of a pre-existing private Blob snapshot. Never outputs raw memory. */
import { list, get } from "@vercel/blob";
import { createHash } from "node:crypto";
import fs from "node:fs";
import ts from "typescript";
const out = { source:"private-blob", commit:process.env.GITHUB_SHA??null, status:"not_configured" };
const token=process.env.BLOB_READ_WRITE_TOKEN;
const expected=process.env.BRAIN_RECOVERY_EXPECTED_SHA256?.trim().toLowerCase();
const compiled=ts.transpileModule(fs.readFileSync("src/lib/historical-memory.ts","utf8"),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
const {historicalDigest,isHistoricalPayload}=await import("data:text/javascript;base64,"+Buffer.from(compiled).toString("base64"));
try {
  if(token){
    const path="sovereign/snapshot-live.json";
    const listed=await list({prefix:path,limit:10,token});
    const hit=listed.blobs.find(item=>item.pathname===path);
    if(!hit)out.status="snapshot_absent";
    else {
      const read=async()=>{
        const result=await get(path,{access:"private",token});
        if(!result||result.statusCode!==200||!result.stream)throw new Error("read_failed");
        const bytes=Buffer.from(await new Response(result.stream).arrayBuffer());
        return {rawSha256:createHash("sha256").update(bytes).digest("hex"),bytes:bytes.length,payload:JSON.parse(bytes.toString("utf8"))};
      };
      const first=await read(),second=await read();
      out.bytes=first.bytes;
      out.uploadedAt=hit.uploadedAt;
      out.rawSha256=first.rawSha256;
      out.repeatReadIdentical=first.rawSha256===second.rawSha256;
      out.canonicalSha256=historicalDigest(first.payload);
      out.schemaValid=isHistoricalPayload(first.payload);
      out.independentAnchorConfigured=Boolean(expected&&/^[a-f0-9]{64}$/.test(expected));
      out.anchorMatches=out.independentAnchorConfigured&&expected===out.canonicalSha256;
      if(out.schemaValid){
        out.ticks=first.payload.ticks;
        out.processed=first.payload.processed;
        out.recordCounts=Object.fromEntries(["beliefs","evidence","predictions","outcomes","signals","contradictions","curiosity","learning","edges"].map(k=>[k,first.payload[k].length]));
      }
      out.status=out.repeatReadIdentical&&out.schemaValid?(out.anchorMatches?"anchored_candidate":"candidate_unanchored"):"candidate_invalid_or_changed";
    }
  }
}catch{out.status="read_failed";}
fs.mkdirSync("evidence",{recursive:true});
fs.writeFileSync("evidence/historical-blob-discovery.json",JSON.stringify(out,null,2));
console.log(JSON.stringify(out,null,2));
