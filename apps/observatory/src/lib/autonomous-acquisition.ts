/**
 * Bounded, read-only external acquisition. Endpoints are selected exclusively
 * by an independently provisioned server registry, never a request or a model.
 * Public HTTPS documents are captures, NOT independently established truth.
 */
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { checkServerIdentity } from "node:tls";
import { verifyJournal } from "./cognitive-continuation";
import { qualifyObservation, type Qualification, type SourceAuthority } from "./epistemic-integrity";
import type { SnapshotPayload } from "./sovereign-persist";

const MAX_BYTES = 262144;
const MAX_SOURCES = 3;
const MAX_MS = 5000;
const safeId = /^[a-zA-Z0-9_-]{1,64}$/;
const digestPattern = /^[a-f0-9]{64}$/;
export type AcquisitionSource = {
  sourceId:string;
  endpoint:string;
  mode:"public_document"|"signed_observation";
};
export type AcquisitionRegistry = {sources:AcquisitionSource[]; authorities:SourceAuthority[]};
export type CapturedDocument = {
  status:"captured_unverified";
  sourceId:string;
  endpoint:string;
  capturedAt:string;
  artifactSha256:string;
  artifact:Uint8Array;
  contentType:string;
  rootDigest:string;
  investigationDigest:string;
  truth:"not_established";
};
export type AcquisitionResult = CapturedDocument |
  {status:"signed_observation";sourceId:string;qualification:Qualification;artifact:Uint8Array} |
  {status:"unavailable";sourceId:string;reason:"source_unavailable"|"source_response_invalid"|"source_authority_mismatch"};
type ResponseBytes = {bytes:Uint8Array;contentType:string};
type Transport = (endpoint:URL)=>Promise<ResponseBytes>;

export function validateEndpoint(raw:string):URL {
  if (typeof raw!=="string" || raw.length>2048) throw Error("invalid_source_endpoint");
  const url=new URL(raw);
  // Explicit DNS names only; no IP literals, credentials, fragments or
  // operator-supplied query strings (which might contain private data).
  if(url.protocol!=="https:" || url.username || url.password || url.port || url.hash || url.search ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(url.hostname) ||
      /\.(?:local|localhost|internal|test|invalid|example|onion)$/.test(url.hostname)) throw Error("invalid_source_endpoint");
  return url;
}

export function publicIpv4(ip:string):boolean {
  const fields=ip.split(".");
  if(fields.length!==4 || fields.some(x=>!/^\d{1,3}$/.test(x)||String(Number(x))!==x||Number(x)>255)) return false;
  const [a,b,c]=fields.map(Number);
  return !(a===0||a===10||a===127||a>=224||
    (a===100&&b>=64&&b<=127)||(a===169&&b===254)||(a===172&&b>=16&&b<=31)||
    (a===192&&(b===168||b===0||(b===88&&c===99)))||(a===198&&(b===18||b===19||(b===51&&c===100)))||
    (a===203&&b===0&&c===113));
}

/** Resolve once, reject non-public addresses, and pin the TLS socket to a
 * validated address. TLS SNI and certificate validation use the original DNS
 * name. Redirects are never followed and no credentials are forwarded. */
export async function captureHttps(endpoint:URL):Promise<ResponseBytes> {
  const url=validateEndpoint(endpoint.href);
  let timer:ReturnType<typeof setTimeout>|undefined;
  let req:ReturnType<typeof request>|undefined;
  let expired=false;
  const deadline=new Promise<never>((_,reject)=>{timer=setTimeout(()=>{expired=true;req?.destroy();reject(Error("source_deadline"));},MAX_MS);});
  const work=(async()=>{
    const addresses=await lookup(url.hostname,{family:4,all:true});
    if(expired)throw Error("source_deadline");
    if(!addresses.length||addresses.some(a=>!publicIpv4(a.address))) throw Error("source_address_rejected");
    return new Promise<ResponseBytes>((resolve,reject)=>{
      req=request({hostname:addresses[0].address,port:443,path:url.pathname,method:"GET",
        servername:url.hostname,checkServerIdentity:(_name,cert)=>checkServerIdentity(url.hostname,cert),
        agent:false,rejectUnauthorized:true,headers:{host:url.hostname,accept:"application/json, text/plain, text/html, application/xml, text/xml",
        "accept-encoding":"identity","user-agent":"Brain-evidence-capture/1.0"}},res=>{
        const contentType=String(res.headers["content-type"]??"").split(";")[0].trim().toLowerCase();
        const length=res.headers["content-length"];
        if(res.statusCode!==200 || !["application/json","text/plain","text/html","application/xml","text/xml"].includes(contentType)||
          (res.headers["content-encoding"]&&res.headers["content-encoding"]!=="identity")||
          (length!==undefined&&(!/^\d+$/.test(length)||Number(length)>MAX_BYTES))) {
          res.destroy();reject(Error("source_response_rejected"));return;
        }
        const chunks:Buffer[]=[];let size=0;
        res.on("data",(chunk:Buffer)=>{size+=chunk.length;if(size>MAX_BYTES){res.destroy();reject(Error("source_size_limit"));}else chunks.push(chunk);});
        res.on("error",reject);
        res.on("end",()=>{if(!size||!res.complete||(length!==undefined&&size!==Number(length))) reject(Error("source_response_incomplete"));else resolve({bytes:Buffer.concat(chunks),contentType});});
      });
      req.on("error",reject);req.end();
    });
  })();
  try{return await Promise.race([work,deadline]);}finally{if(timer)clearTimeout(timer);}
}

export function validateRegistry(registry:AcquisitionRegistry):AcquisitionRegistry {
  if(!registry || !Array.isArray(registry.sources)||!Array.isArray(registry.authorities)||registry.sources.length>MAX_SOURCES||registry.authorities.length>32) throw Error("invalid_acquisition_registry");
  const seen=new Set<string>(), endpoints=new Set<string>();
  for(const source of registry.sources){
    if(!source||typeof source.sourceId!=="string"||!safeId.test(source.sourceId)||seen.has(source.sourceId)||!["public_document","signed_observation"].includes(source.mode))throw Error("invalid_acquisition_source");
    const endpoint=validateEndpoint(source.endpoint).href;
    if(endpoints.has(endpoint))throw Error("duplicate_acquisition_endpoint");
    if(source.mode==="signed_observation"&&!registry.authorities.some(a=>a&&a.sourceId===source.sourceId&&!a.revoked))throw Error("missing_acquisition_authority");
    seen.add(source.sourceId);endpoints.add(endpoint);
  }
  if(registry.authorities.some(a=>!a||typeof a.sourceId!=="string"||typeof a.keyId!=="string"||typeof a.publicKeyPem!=="string"||typeof a.revoked!=="boolean"))throw Error("invalid_acquisition_authority");
  return {sources:registry.sources.map(s=>({...s})),authorities:registry.authorities.map(a=>({...a}))};
}

/** No private claim, root hash, investigation identifier or credentials are
 * transmitted to the external source. The pull endpoint publishes its own data.
 * Signed feeds must already carry the exact investigation binding. */
export async function acquireForInvestigation(root:SnapshotPayload,rootDigest:string,untrustedJournal:unknown,
  investigationDigest:string,registry:AcquisitionRegistry,now:string,transport:Transport=captureHttps):Promise<AcquisitionResult[]> {
  if(!digestPattern.test(rootDigest)||!digestPattern.test(investigationDigest)||!Number.isFinite(Date.parse(now))||
     new Date(now).toISOString()!==now)throw Error("invalid_acquisition_context");
  const journal=verifyJournal(untrustedJournal,root,rootDigest);
  const cycle=journal.cycles.find(c=>c.digest===investigationDigest);
  if(!cycle||!cycle.plan.beliefId||cycle.completedAt>now)throw Error("investigation_not_found_or_unbound");
  const approved=validateRegistry(registry);
  const target={rootDigest,investigationDigest,beliefId:cycle.plan.beliefId,predictionId:cycle.plan.predictionId,openedAt:cycle.completedAt,now};
  return Promise.all(approved.sources.map(async(source):Promise<AcquisitionResult>=>{
    const endpoint=validateEndpoint(source.endpoint);
    let response:ResponseBytes;
    try{response=await transport(endpoint);}catch{return {status:"unavailable",sourceId:source.sourceId,reason:"source_unavailable"};}
    if(response.bytes.byteLength<1||response.bytes.byteLength>MAX_BYTES)return {status:"unavailable",sourceId:source.sourceId,reason:"source_response_invalid"};
    if(source.mode==="public_document")return {status:"captured_unverified",sourceId:source.sourceId,endpoint:endpoint.href,capturedAt:now,
      artifactSha256:createHash("sha256").update(response.bytes).digest("hex"),artifact:response.bytes,contentType:response.contentType,
      rootDigest,investigationDigest,truth:"not_established"};
    try{
      if(response.contentType!=="application/json")throw Error("invalid_signed_feed");
      const envelope=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(response.bytes));
      if(!envelope||typeof envelope!=="object"||typeof envelope.artifactBase64!=="string"||
         !/^[a-zA-Z0-9+/]*={0,2}$/.test(envelope.artifactBase64))throw Error("invalid_signed_feed");
      if(envelope.observation?.sourceId!==source.sourceId)return {status:"unavailable",sourceId:source.sourceId,reason:"source_authority_mismatch"};
      const artifact=Buffer.from(envelope.artifactBase64,"base64");
      if(artifact.toString("base64")!==envelope.artifactBase64)throw Error("invalid_artifact_encoding");
      const qualification=qualifyObservation(envelope.observation,artifact,approved.authorities,target);
      return {status:"signed_observation",sourceId:source.sourceId,qualification,artifact};
    }catch{return {status:"unavailable",sourceId:source.sourceId,reason:"source_response_invalid"};}
  }));
}
