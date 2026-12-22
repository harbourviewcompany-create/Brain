import {createHmac,timingSafeEqual} from "node:crypto";
/** A continuation is issued only after walking committed ancestry. It is not
 * an independent rollback anchor or proof that the current head is unchanged. */
export type TaskHistoryCursor={rootDigest:string;commandId:string;headDigest:string;headSequence:number;nextDigest:string;nextSequence:number;expires:number};
const hex=/^[a-f0-9]{64}$/,id=/^op2?-[a-f0-9]{64}$/;
const lifetime=15*60*1000;
function mac(payload:string,secret:string){
 const key=createHmac("sha256",secret).update("brain-task-history-cursor-key-v1").digest();
 return createHmac("sha256",key).update(payload).digest();
}
function valid(v:unknown,commandId:string,now:number):v is TaskHistoryCursor{
 if(!v||typeof v!=="object"||Array.isArray(v))return false;
 const c=v as TaskHistoryCursor;
 return Object.keys(c).sort().join("|")==="commandId|expires|headDigest|headSequence|nextDigest|nextSequence|rootDigest"&&
 typeof c.rootDigest==="string"&&hex.test(c.rootDigest)&&typeof c.headDigest==="string"&&hex.test(c.headDigest)&&
 typeof c.nextDigest==="string"&&hex.test(c.nextDigest)&&c.commandId===commandId&&id.test(c.commandId)&&
 Number.isSafeInteger(c.headSequence)&&Number.isSafeInteger(c.nextSequence)&&c.nextSequence>=1&&c.nextSequence<c.headSequence&&
 Number.isSafeInteger(c.expires)&&c.expires>now&&c.expires<=now+lifetime;
}
export function createTaskHistoryCursor(input:Omit<TaskHistoryCursor,"expires">,secret:string,now=Date.now(),expires=now+lifetime){
 const value={...input,expires};
 if(!secret||!valid(value,input.commandId,now))throw Error("task_history_cursor_invalid");
 const payload=Buffer.from(JSON.stringify(value)).toString("base64url");
 return payload+"."+mac(payload,secret).toString("base64url");
}
export function readTaskHistoryCursor(token:string,commandId:string,secret:string,now=Date.now()):TaskHistoryCursor{
 if(!secret||token.length>1024||! /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(token))throw Error("task_history_cursor_invalid");
 const [payload,signature]=token.split(".");
 const bytes=Buffer.from(payload,"base64url"),actual=Buffer.from(signature,"base64url");
 if(bytes.toString("base64url")!==payload||actual.toString("base64url")!==signature||!timingSafeEqual(actual,mac(payload,secret)))throw Error("task_history_cursor_invalid");
 let value:unknown;try{value=JSON.parse(bytes.toString("utf8"));}catch{throw Error("task_history_cursor_invalid");}
 if(!valid(value,commandId,now))throw Error("task_history_cursor_invalid");
 return value;
}
