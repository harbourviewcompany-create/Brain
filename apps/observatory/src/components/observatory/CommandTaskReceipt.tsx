"use client";
import {useEffect,useState} from "react";
import type {commandTaskReceipt} from "@/lib/investigation-planner";
type Receipt=ReturnType<typeof commandTaskReceipt>&{headSequence:number;pageSequence:number;scanReachedGenesis:boolean;nextCursor:string|null;pagingAvailable:boolean};

// Validate every field consumed by the renderer before accepting a receipt.
const record=(v:unknown):v is Record<string,unknown>=>typeof v==="object"&&v!==null&&!Array.isArray(v);
const count=(v:unknown)=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=0;
const strings=(v:unknown)=>Array.isArray(v)&&v.every(x=>typeof x==="string");
const nullableString=(v:unknown)=>v===null||typeof v==="string";
function validReceipt(v:unknown,id:string):v is Receipt {
 if(!record(v)||v.commandId!==id||!["active","resolved","blocked","unsupported","not_observed"].includes(String(v.status))||!count(v.headSequence)||!count(v.pageSequence)||typeof v.scanReachedGenesis!=="boolean"||typeof v.pagingAvailable!=="boolean"||!nullableString(v.nextCursor))return false;
 if(v.status==="unsupported"||v.status==="not_observed")return v.receipt===null;
 const r=v.receipt;
 return record(r)&&typeof r.goal==="string"&&(r.conclusion===null||(record(r.conclusion)&&typeof r.conclusion.verdict==="string"))&&Array.isArray(r.checks)&&r.checks.every(c=>record(c)&&typeof c.id==="string"&&typeof c.objective==="string"&&strings(c.dependsOn)&&count(c.attempts)&&nullableString(c.statement)&&(c.values===null||strings(c.values))&&nullableString(c.learning)&&nullableString(c.eventDigest)&&typeof c.evidenceInWindow==="boolean"&&(c.result===null||(record(c.result)&&typeof c.result.value==="boolean"&&count(c.result.sequence)&&strings(c.result.evidenceIds)))&&Array.isArray(c.evidence)&&c.evidence.every(e=>record(e)&&typeof e.source==="string"&&typeof e.observedAt==="string"&&typeof e.digest==="string"));
}
export function CommandTaskReceipt({commandId}:{commandId:string}){
 const [refresh,setRefresh]=useState(0);
 const [page,setPage]=useState<{id:string;token:string}|null>(null);
 const cursor=page?.id===commandId?page.token:null;
 const [view,setView]=useState<{id:string;refresh:number;cursor:string|null;data:Receipt|null;error:boolean}|null>(null);
 useEffect(()=>{
  const controller=new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failures=0;
  const load=async()=>{
   if(controller.signal.aborted)return;
   if(document.visibilityState==="hidden"){timer=setTimeout(load,15000);return;}
   let repeat=false;
   const request=new AbortController();
   const abort=()=>request.abort();
   controller.signal.addEventListener("abort",abort,{once:true});
   const deadline=setTimeout(abort,10000);
   try{
    const response=await fetch("/api/brain/executive?command_task="+encodeURIComponent(commandId)+(cursor?"&cursor="+encodeURIComponent(cursor):""),{cache:"no-store",signal:request.signal});
    if(!response.ok)throw Error("task_unavailable");
    const data:unknown=await response.json();
    if(!validReceipt(data,commandId))throw Error("invalid_receipt");
    failures=0;
    repeat=!cursor&&(data.status==="active"||data.status==="not_observed");
    if(!controller.signal.aborted)setView({id:commandId,refresh,cursor,data,error:false});
   }catch{failures++;repeat=!cursor;if(!controller.signal.aborted)setView(previous=>({id:commandId,refresh,cursor,data:previous?.id===commandId&&previous.cursor===cursor?previous.data:null,error:true}));}
   finally{clearTimeout(deadline);controller.signal.removeEventListener("abort",abort);if(repeat&&!controller.signal.aborted)timer=setTimeout(load,Math.min(60000,15000*2**Math.min(failures,2)));}
  };
  void load();return()=>{controller.abort();if(timer!==undefined)clearTimeout(timer);};
 },[commandId,refresh,cursor]);
 const current=view?.id===commandId&&view.refresh===refresh&&view.cursor===cursor?view:null;
 const receipt=current?.data?.receipt;
 return <section aria-label="Task result" className="mt-3 rounded-xl border border-cockpit-border bg-cockpit-panel p-3 text-sm break-words space-y-2">
   <header className="flex flex-wrap items-center justify-between gap-2">
    <h3 className="font-semibold">Task result</h3>
    <button type="button" className="min-h-11 rounded border border-cockpit-border px-3 py-2" onClick={()=>{setPage(null);setRefresh(n=>n+1);}}>Refresh result</button>
   </header>
   <p role="status">{!current?"Reading committed task…":current.error?(current.data?"Task refresh failed; showing last verified result, not current status.":"Task ledger unavailable; no result confirmed."):current.data?.status==="not_observed"?"No task observed in the verified history window. It may be queued or outside the window.":current.data?.status==="unsupported"?"Command retained; no supported plan was compiled.":current.data?.status==="active"?"Investigation recorded as active (automatic read refresh)":current.data?.status==="blocked"?"Investigation blocked by missing evidence":"Investigation resolved"}</p>
   {current?.data&&<p className="text-xs">Verified history through sequence {current.data.pageSequence}{cursor?" · earlier page of observed head "+current.data.headSequence:""}{current.data.scanReachedGenesis?" · reached beginning of ledger":""}.</p>}
   {receipt&&<>
    <strong>{receipt.goal}</strong>
    <p>{receipt.checks.filter(c=>c.result!==null).length}/{receipt.checks.length} checks completed{receipt.conclusion?" · conclusion: "+receipt.conclusion.verdict:""}</p>
    {receipt.checks.map(check=><div key={check.id} className="rounded border border-cockpit-border p-2 space-y-1">
      <strong>{check.objective.replaceAll("_"," ")}</strong>
      <p>{check.result===null?"Evidence pending":check.result.value?"Match":"Difference"} · {check.attempts} attempts</p>
      {check.statement&&<p>{check.statement}</p>}
      {check.values&&<p className="break-all">Compared values: {check.values.join(" / ")}</p>}
      {check.dependsOn.length>0&&<p>Prerequisites: {check.dependsOn.join(", ")}</p>}
      {check.result&&<p>Committed result sequence: {check.result.sequence}</p>}
      {check.learning&&<p>Recorded learning outcome: {check.learning.replaceAll("_"," ")}. This is a ledger outcome, not proof of improved future performance.</p>}
      {check.result&&!check.evidenceInWindow&&<p>Evidence identifiers retained; original observation outside this read window.</p>}
      {check.result&&<details><summary>Result evidence identifiers</summary>{check.result.evidenceIds.map(id=><code key={id} className="block break-all">{id}</code>)}</details>}
      {check.evidence.length>0&&<details><summary>Evidence ({check.evidence.length})</summary>
       {check.evidence.map(e=><div key={e.digest} className="mt-2"><p>{e.source.replaceAll("_"," ")} · {e.observedAt}</p><code className="break-all">{e.digest}</code></div>)}
       {check.eventDigest&&<p className="break-all">Committed event: {check.eventDigest}</p>}
      </details>}
    </div>)}
   </>}
   {current?.data?.nextCursor&&<button type="button" className="min-h-11 rounded border border-cockpit-border px-3 py-2" onClick={()=>{const token=current.data?.nextCursor;if(token)setPage({id:commandId,token});}}>Search earlier committed history</button>}
   {current?.data&&!current.data.scanReachedGenesis&&!current.data.pagingAvailable&&<p>Earlier history lookup unavailable; refresh does not establish absence.</p>}
 </section>;
}
