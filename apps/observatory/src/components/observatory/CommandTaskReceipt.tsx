"use client";
import {useEffect,useState} from "react";
import type {commandTaskReceipt} from "@/lib/investigation-planner";
type Receipt=ReturnType<typeof commandTaskReceipt>;
export function CommandTaskReceipt({commandId}:{commandId:string}){
 const [refresh,setRefresh]=useState(0);
 const [view,setView]=useState<{id:string;refresh:number;data:Receipt|null;error:boolean}|null>(null);
 useEffect(()=>{
  const controller=new AbortController();
  const load=async()=>{
   try{
    const response=await fetch("/api/brain/executive?command_task="+encodeURIComponent(commandId),{cache:"no-store",signal:controller.signal});
    if(!response.ok)throw Error("task_unavailable");
    const data=await response.json() as Receipt;
    if(data.commandId!==commandId||!["active","resolved","blocked","unsupported","not_observed"].includes(data.status))throw Error("invalid_receipt");
    if(!controller.signal.aborted)setView({id:commandId,refresh,data,error:false});
   }catch{if(!controller.signal.aborted)setView({id:commandId,refresh,data:null,error:true});}
  };
  void load();return()=>controller.abort();
 },[commandId,refresh]);
 const current=view?.id===commandId&&view.refresh===refresh?view:null;
 const receipt=current?.data?.receipt;
 return <section aria-label="Task result" className="mt-3 rounded-xl border border-cockpit-border bg-cockpit-panel p-3 text-sm break-words space-y-2">
   <header className="flex flex-wrap items-center justify-between gap-2">
    <h3 className="font-semibold">Task result</h3>
    <button type="button" className="min-h-11 rounded border border-cockpit-border px-3 py-2" onClick={()=>setRefresh(n=>n+1)}>Refresh result</button>
   </header>
   <p role="status">{!current?"Reading committed task…":current.error?"Task ledger unavailable; no result confirmed.":current.data?.status==="not_observed"?"No task observed in the verified history window. It may be queued or outside the window.":current.data?.status==="unsupported"?"Command retained; no supported plan was compiled.":current.data?.status==="active"?"Investigation in progress":current.data?.status==="blocked"?"Investigation blocked by missing evidence":"Investigation resolved"}</p>
   {receipt&&<>
    <strong>{receipt.goal}</strong>
    <p>{receipt.checks.filter(c=>c.result!==null).length}/{receipt.checks.length} checks completed{receipt.conclusion?" · conclusion: "+receipt.conclusion.verdict:""}</p>
    {receipt.checks.map(check=><div key={check.id} className="rounded border border-cockpit-border p-2 space-y-1">
      <strong>{check.objective.replaceAll("_"," ")}</strong>
      <p>{check.result===null?"Evidence pending":check.result.value?"Match":"Difference"} · {check.attempts} attempts</p>
      {check.statement&&<p>{check.statement}</p>}
      {check.values&&<p className="break-all">Compared values: {check.values.join(" / ")}</p>}
      {check.result&&!check.evidenceInWindow&&<p>Evidence identifiers retained; original observation outside this read window.</p>}
      {check.evidence.length>0&&<details><summary>Evidence ({check.evidence.length})</summary>
       {check.evidence.map(e=><div key={e.digest} className="mt-2"><p>{e.source.replaceAll("_"," ")} · {e.observedAt}</p><code className="break-all">{e.digest}</code></div>)}
       {check.eventDigest&&<p className="break-all">Committed event: {check.eventDigest}</p>}
      </details>}
    </div>)}
   </>}
 </section>;
}
