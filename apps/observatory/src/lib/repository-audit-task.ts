import { historicalDigest } from "./historical-memory";
export type SourceFile={path:string;content:string};
export type Finding={path:string;line:number;rule:string;lineDigest:string};
export type AuditStrategy="manifest-first"|"lexical";
export type AuditInput={commit:string;files:readonly SourceFile[]};
const rules=[{id:"empty-catch",pattern:/catch\s*(?:\([^)]*\))?\s*\{\s*\}/},{id:"disabled-tls",pattern:/rejectUnauthorized\s*:\s*false/},{id:"dynamic-eval",pattern:/\beval\s*\(/}];
/** Bounded static candidate detection, not a proof of exploitable defects. */
export function auditRepository(input:AuditInput,strategy:AuditStrategy,budget=100){
 if(!/^[a-f0-9]{40}$/.test(input.commit)||!Number.isSafeInteger(budget)||budget<1||budget>200||input.files.length>200||!["manifest-first","lexical"].includes(strategy))throw Error("audit_input_invalid");
 const paths=new Set<string>();let bytes=0;
 for(const f of input.files){if(!f.path||f.path.startsWith("/")||f.path.split("/").includes("..")||paths.has(f.path))throw Error("audit_path_invalid");paths.add(f.path);bytes+=Buffer.byteLength(f.content);if(bytes>2_000_000)throw Error("audit_input_size");}
 const priority=(p:string)=>/\b(auth|security|config|api)\b/i.test(p)?0:1;
 const files=[...input.files].sort((a,b)=>(strategy==="manifest-first"?priority(a.path)-priority(b.path):0)||(a.path<b.path?-1:a.path>b.path?1:0));
 const findings:Finding[]=[];
 for(const f of files.slice(0,budget))for(const [i,line] of f.content.split("\n").entries())for(const rule of rules)if(rule.pattern.test(line))findings.push({path:f.path,line:i+1,rule:rule.id,lineDigest:historicalDigest(line)});
 return {commit:input.commit,inputDigest:historicalDigest(input),strategy,inspected:files.slice(0,budget).map(f=>f.path),totalFiles:files.length,findings,scope:"static_candidates_only" as const};
}
export type AuditResult=ReturnType<typeof auditRepository>;
/** Ground truth must be independently curated and authenticated by the caller. */
export function scoreAudit(result:AuditResult,expected:readonly Finding[]){
 const key=(f:Finding)=>historicalDigest(f);
 const truth=new Set(expected.map(key)),predicted=new Set(result.findings.map(key));
 const tp=[...predicted].filter(x=>truth.has(x)).length;
 const fp=predicted.size-tp,fn=truth.size-tp;
 const denominator=2*tp+fp+fn;
 return {tp,fp,fn,score:denominator?2*tp/denominator:1,benchmarkDigest:historicalDigest([...truth].sort()),executionDigest:historicalDigest(result)};
}
