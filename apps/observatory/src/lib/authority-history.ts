/** B22-023: signed, versioned authority history. Pure candidate, no I/O.
 * Trust comes from independently configured governance key and head digest,
 * never from an authority list or head supplied by an untrusted request.
 */
import { createPublicKey, verify } from "node:crypto";
import { historicalDigest } from "./historical-memory";

type Grant = { kind:"grant"; role:"source"|"reviewer"; principalId:string; keyId:string;
  publicKeyPem:string; independenceGroup:string; validFrom:string; validUntil:string };
type Retirement = { kind:"retire"; keyId:string };
type Compromise = { kind:"compromise"; keyId:string; affectedFrom:string };
type Change = Grant|Retirement|Compromise;
export type AuthorityEvent = { schema:"brain-authority-event-v1"; rootDigest:string;
  sequence:number; previousDigest:string; recordedAt:string; change:Change; signature:string };
type Entry = Grant & { grantedAt:string; grantSequence:number; retiredAt:string|null; compromisedFrom:string|null; fingerprint:string };
export type AuthorityTrust = { rootDigest:string; headDigest:string; governancePublicKeyPem:string };
const hex=/^[a-f0-9]{64}$/;
const ident=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const obj=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==="object"&&!Array.isArray(v);
const str=(v:unknown,pattern:RegExp):v is string=>typeof v==="string"&&pattern.test(v);
const iso=(v:unknown):v is string=>typeof v==="string"&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const fields=(v:unknown,keys:string)=>obj(v)&&Object.keys(v).sort().join("|")===keys.split("|").sort().join("|");
function key(pem:string){
  if(typeof pem!=="string"||pem.length>4096||!pem.startsWith("-----BEGIN PUBLIC KEY-----"))throw Error("authority_public_key_invalid");
  const k=createPublicKey(pem);
  if(k.asymmetricKeyType!=="ed25519")throw Error("authority_public_key_invalid");
  return k;
}
function fingerprint(pem:string){return key(pem).export({type:"spki",format:"der"}).toString("base64");}
export function authoritySigningMessage(event:Omit<AuthorityEvent,"signature">){
  return Buffer.from("brain-authority-event-v1:"+historicalDigest(event),"utf8");
}
function signed(message:Buffer,signature:unknown,publicKey:ReturnType<typeof key>){
  return str(signature,/^[A-Za-z0-9_-]{86}$/)&&Buffer.from(signature,"base64url").toString("base64url")===signature&&
    verify(null,message,publicKey,Buffer.from(signature,"base64url"));
}
/** Verify the whole bounded history against an independently retained head.
 * A valid older prefix is NOT accepted as the current head. */
export function verifyAuthorityHistory(value:unknown,trust:AuthorityTrust){
  if(!str(trust.rootDigest,hex)||!str(trust.headDigest,hex)||!Array.isArray(value)||value.length>4096)throw Error("authority_history_invalid");
  const governor=key(trust.governancePublicKeyPem);
  const entries=new Map<string,Entry>(), heads:string[]=[trust.rootDigest], recorded:string[]=[];
  for(const input of value){
    if(!fields(input,"schema|rootDigest|sequence|previousDigest|recordedAt|change|signature")||!obj(input)||
      input.schema!=="brain-authority-event-v1"||input.rootDigest!==trust.rootDigest||
      input.sequence!==heads.length||input.previousDigest!==heads.at(-1)||!iso(input.recordedAt)||
      (recorded.at(-1)??"")>input.recordedAt||!obj(input.change))throw Error("authority_event_invalid");
    const event=input as unknown as AuthorityEvent;
    const {signature,...unsigned}=event;
    if(!signed(authoritySigningMessage(unsigned),signature,governor))throw Error("authority_signature_invalid");
    const c=event.change;
    if(!str(c.keyId,ident))throw Error("authority_key_id_invalid");
    if(c.kind==="grant"){
      if(!fields(c,"kind|role|principalId|keyId|publicKeyPem|independenceGroup|validFrom|validUntil")||
        !["source","reviewer"].includes(c.role)||!str(c.principalId,ident)||!str(c.independenceGroup,ident)||
        !iso(c.validFrom)||!iso(c.validUntil)||c.validFrom<event.recordedAt||c.validUntil<=c.validFrom||entries.has(c.keyId))
        throw Error("authority_grant_invalid");
      const fp=fingerprint(c.publicKeyPem);
      if(fp===governor.export({type:"spki",format:"der"}).toString("base64")||
        [...entries.values()].some(e=>e.fingerprint===fp))throw Error("authority_key_reused");
      entries.set(c.keyId,{...c,grantedAt:event.recordedAt,grantSequence:event.sequence,retiredAt:null,compromisedFrom:null,fingerprint:fp});
    }else if(c.kind==="retire"){
      const old=entries.get(c.keyId);
      if(!fields(c,"kind|keyId")||!old||old.retiredAt!==null)throw Error("authority_retirement_invalid");
      entries.set(c.keyId,{...old,retiredAt:event.recordedAt});
    }else if(c.kind==="compromise"){
      const old=entries.get(c.keyId);
      if(!fields(c,"kind|keyId|affectedFrom")||!old||!iso(c.affectedFrom)||c.affectedFrom>event.recordedAt||
        (old.compromisedFrom!==null&&c.affectedFrom>=old.compromisedFrom))throw Error("authority_compromise_invalid");
      entries.set(c.keyId,{...old,compromisedFrom:c.affectedFrom});
    }else throw Error("authority_change_invalid");
    recorded.push(event.recordedAt);heads.push(historicalDigest(event));
  }
  if(heads.at(-1)!==trust.headDigest)throw Error("authority_head_mismatch");
  return Object.freeze({rootDigest:trust.rootDigest,headDigest:trust.headDigest,
    heads:Object.freeze(heads),recorded:Object.freeze(recorded),entries:Object.freeze([...entries.values()].map(e=>Object.freeze(e)))});
}
type History=ReturnType<typeof verifyAuthorityHistory>;
export type AuthorityReceipt={schema:"brain-authority-receipt-v1";rootDigest:string;authorityHead:string;keyId:string;
  role:"source"|"reviewer";principalId:string;subjectDigest:string;issuedAt:string;signature:string};
export function receiptSigningMessage(receipt:Omit<AuthorityReceipt,"signature">){
  return Buffer.from("brain-authority-receipt-v1:"+historicalDigest(receipt),"utf8");
}
/** Historical replay checks eligibility at issue time. New admission additionally
 * requires current eligibility, current anchored registry and a bounded clock.
 * A compromise is explicit reappraisal, never silent deletion of history.
 */
export function assessAuthorityReceipt(input:unknown,history:History,expected:{role:"source"|"reviewer";principalId:string;subjectDigest:string;now:string;mode:"replay"|"admission"}){
  const reject=(reason:string)=>({status:"rejected" as const,reason});
  if(!obj(input)||!fields(input,"schema|rootDigest|authorityHead|keyId|role|principalId|subjectDigest|issuedAt|signature")||
    input.schema!=="brain-authority-receipt-v1"||input.rootDigest!==history.rootDigest||
    input.role!==expected.role||input.principalId!==expected.principalId||input.subjectDigest!==expected.subjectDigest||
    !str(input.subjectDigest,hex)||!str(input.keyId,ident)||!str(input.authorityHead,hex)||!iso(input.issuedAt)||
    !iso(expected.now)||(history.recorded.at(-1)??"")>expected.now||input.issuedAt>expected.now||!["replay","admission"].includes(expected.mode))return reject("receipt_malformed_or_mismatched");
  const index=history.heads.indexOf(input.authorityHead);
  const entry=history.entries.find(e=>e.keyId===input.keyId);
  if(index<=0||!entry||entry.role!==input.role||entry.principalId!==input.principalId||
    history.recorded[index-1]>input.issuedAt||entry.grantSequence>index||
    input.issuedAt<entry.validFrom||input.issuedAt>=entry.validUntil||
    (entry.retiredAt!==null&&input.issuedAt>=entry.retiredAt))return reject("receipt_authority_ineligible");
  const {signature,...unsigned}=input as unknown as AuthorityReceipt;
  try{if(!signed(receiptSigningMessage(unsigned),signature,key(entry.publicKeyPem)))return reject("receipt_signature_invalid");}
  catch{return reject("receipt_signature_invalid");}
  if(expected.mode==="admission"&&(input.authorityHead!==history.headDigest||
    Date.parse(expected.now)-Date.parse(input.issuedAt)>300000||expected.now<entry.validFrom||expected.now>=entry.validUntil||
    (entry.retiredAt!==null&&expected.now>=entry.retiredAt)||entry.compromisedFrom!==null))return reject("receipt_admission_ineligible");
  if(entry.compromisedFrom!==null&&input.issuedAt>=entry.compromisedFrom)return {status:"reappraisal_required" as const,reason:"historical_key_compromise",receiptDigest:historicalDigest(input)};
  return {status:"attributed" as const,receiptDigest:historicalDigest(input),independenceGroup:entry.independenceGroup,truth:"not_established" as const};
}
