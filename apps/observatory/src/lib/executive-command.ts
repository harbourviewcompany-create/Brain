/** Explicit operator intent routing. Unknown text is retained but never
 * represented as a supported external investigation. */
import type { CommandEvent } from "./operator-cognition";
import type { Objective } from "./executive-model";
export const COMMAND_SCAN_LIMIT=16;
export type CommandReference={sequence:number;id:string;digest:string;content:string;mode:string};
export function investigationObjective(content:string,mode:string):Objective|null {
  if(mode!=="inspect"&&mode!=="solve")return null;
  const normalized=content.trim().toLowerCase().replace(/\s+/g," ");
  if(normalized==="investigate deployment alignment"||normalized==="investigate deployment_alignment")return "deployment_alignment";
  if(normalized==="investigate dependency currency"||normalized==="investigate dependency_currency")return "dependency_currency";
  return null;
}
export function commandReference(event:CommandEvent):CommandReference {
  return {sequence:event.sequence,id:event.id,digest:event.digest,content:event.input.content,mode:event.input.mode};
}
export function planCommandBatch(after:number,refs:CommandReference[],classify:typeof investigationObjective=investigationObjective){
  if(!Number.isSafeInteger(after)||after<0||!Array.isArray(refs)||refs.length>COMMAND_SCAN_LIMIT)throw Error("command_scan_invalid");
  let cursor=after;let objective:Objective|null=null;let selected:CommandReference|null=null;
  const scanned:CommandReference[]=[];
  for(const ref of refs){
    if(!ref||ref.sequence!==cursor+1||!Number.isSafeInteger(ref.sequence)||!/^op2?-[a-f0-9]{64}$/.test(ref.id)||! /^[a-f0-9]{64}$/.test(ref.digest)||
      typeof ref.content!=="string"||!ref.content.trim()||ref.content.length>4000||!["teach","solve","inspect","challenge","build_capability","explain_change"].includes(ref.mode))throw Error("command_reference_invalid");
    if(selected)throw Error("command_batch_after_selection");
    scanned.push(ref);cursor=ref.sequence;
    objective=classify(ref.content,ref.mode);
    if(objective)selected=ref;
  }
  return {cursor,objective,selected,scanned};
}
export function takeCommandBatch(after:number,events:CommandEvent[],classify:typeof investigationObjective=investigationObjective):CommandReference[]{
  const refs:CommandReference[]=[];
  for(const event of events.slice(0,COMMAND_SCAN_LIMIT)){
    const ref=commandReference(event);refs.push(ref);
    if(classify(ref.content,ref.mode))break;
  }
  planCommandBatch(after,refs,classify);
  return refs;
}
