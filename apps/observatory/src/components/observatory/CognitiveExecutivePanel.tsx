"use client";
import { useEffect, useRef, useState } from "react";
import type { ExecutiveEvent, ExecutiveState, Objective } from "@/lib/executive-model";
type View={state:ExecutiveState;latest:ExecutiveEvent|null;status?:string;checkpointTicks?:number;commandCount?:number;execution_status?:string};
const titles:Record<Objective,string>={deployment_alignment:"Deployment alignment",dependency_currency:"Dependency currency"};
export function CognitiveExecutivePanel() {
  const [data,setData]=useState<View|null>(null);
  const [readError,setReadError]=useState<string|null>(null);
  const [actionMessage,setActionMessage]=useState<string|null>(null);
  const [busy,setBusy]=useState(false);
  const active=useRef(false);
  const epoch=useRef(0);
  useEffect(()=>{
    if(busy)return;
    const controller=new AbortController();
    let newest=0;
    async function load(){
      if(active.current)return;
      const generation=epoch.current,request=++newest;
      const current=()=>!controller.signal.aborted&&!active.current&&generation===epoch.current&&request===newest;
      try{const r=await fetch("/api/brain/executive?diagnostics=1",{cache:"no-store",signal:controller.signal});
        if(!r.ok){const body=await r.json().catch(()=>null);throw Error(typeof body?.detail==="string"?body.detail:"Executive history unavailable");}
        const v=await r.json() as View;if(current()){setData(v);setReadError(null);}}
      catch(e){if(current())setReadError(e instanceof Error?e.message:"Executive history unavailable");}
    }
    void load();
    const timer=window.setInterval(()=>{void load();},60000);
    return ()=>{controller.abort();window.clearInterval(timer);};
  },[busy]);
  async function investigate(objective?:Objective) {
    if(active.current)return;
    active.current=true;epoch.current++;setBusy(true);setActionMessage(null);
    try{const r=await fetch("/api/brain/executive",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(objective?{objective}:{next_cycle:true})});
      const body=await r.json().catch(()=>null);
      if(!r.ok){
        const stages=["checkpoint","executive_read","command_scan","memory_context","evidence_acquisition","event_construction","immutable_event","head_publication","commit_readback"];
        const stage=stages.includes(body?.stage)?" at "+body.stage.replaceAll("_"," "):"";
        setActionMessage(body?.publication==="not_started"
          ?"Investigation stopped"+stage+" before publishing its head. No automatic retry."
          :"Investigation not confirmed"+stage+". Checking the recorded state; no automatic retry.");
        return;
      }
      if(!body?.state)throw Error("invalid_response");
      setData(body as View);setReadError(null);
      setActionMessage(body.status==="already_attempted"?"Operator investigation already attempted this hour.":body.status==="concurrent_attempt_committed"?"A concurrent investigation was committed.": "Executive result recorded and read back.");
    }catch{setActionMessage("Investigation response unavailable. Checking the recorded state; no automatic retry.");}
    finally{active.current=false;setBusy(false);}
    // The next effect refreshes the complete authenticated diagnostic immediately.
  }
  return <section aria-label="Cognitive executive" className="rounded-xl border border-cockpit-border bg-cockpit-panel p-4 space-y-3 text-sm">
    <h2 className="font-semibold text-cockpit-text">COGNITIVE EXECUTIVE</h2>
    <p className="text-cockpit-muted">Evidence-linked investigation · historical memory remains immutable. Scheduled and operator-triggered execution, not a continuous daemon.</p>
    {readError&&<p role="status" className="text-cockpit-muted">Diagnostic refresh failed: {readError}{data?" · showing last verified read":""}</p>}
    {actionMessage&&<p role="status" className="text-cockpit-muted">{actionMessage}</p>}
    {data&&<><p>{data.state.completed} evidence-complete investigations · {data.state.sequence} recorded attempts</p>
      <p>Command cursor: {data.state.commandCursor??0}{data.commandCount!==undefined?` / ${data.commandCount} durable commands`:""}</p>
      {data.checkpointTicks!==undefined&&<p>Verified historical checkpoint: {data.checkpointTicks} cycles (immutable)</p>}
      {!data.latest&&<p>No committed executive attempt has been observed.</p>}
      {data.state.workspace&&<div className="rounded border border-cockpit-border p-2 space-y-1"><strong>Persistent cognitive workspace</strong>
        <p>{data.state.workspace.slots.length}/{data.state.workspace.capacity} attention slots · {titles[data.state.workspace.focus]}</p>
        <p>Last committed workspace sequence: {data.state.workspace.sequence}</p>
        <p>{Object.entries(data.state.workspace.tasks).map(([key,task])=>titles[key as Objective]+": "+task.status.replaceAll("_"," ")).join(" · ")}</p>
        <p>Evicted attention references remain in the underlying memory ledger.</p></div>}
      
      {data.latest&&<div className="space-y-1"><strong>{titles[data.latest.objective]}</strong><p>Decision: {data.latest.decision==="abstain"?"Insufficient evidence":data.latest.decision}</p>
        {data.latest.commandBatch&&<p>{data.latest.commandBatch.length} command records evaluated for supported investigation intent.</p>}
        <p className="break-words">{data.latest.revision?.statement??"No knowledge revision was made."}</p>
        {data.latest.learningResult&&<p>Learning outcome: {data.latest.learningResult.kind.replaceAll("_"," ")}</p>}
        {data.latest.reasoning&&<p>Logical evaluation: {data.latest.reasoning.result.verdict} · {data.latest.reasoning.facts.length} attributed facts · {data.latest.evictedAttention?.length??0} attention references evicted</p>}
        {data.latest.memoryContext&&<p>Verified read context: {data.latest.memoryContext.objectives[data.latest.objective].references.length} historical references · predecessor sequence {data.latest.memoryContext.headSequence} · {data.latest.memoryContext.historyComplete?"complete observed ancestry":"bounded ancestry"}</p>}
        <small>{data.latest.completedAt}</small></div>}
      {Object.values(data.state.knowledge).map(k=><div key={k.objective} className="rounded border border-cockpit-border p-2 break-words"><strong>{titles[k.objective]} · revision {k.revision}</strong><p>{k.statement}</p><small>{k.observedAt}</small></div>)}</>}
    <p>In Inspect or Solve mode, submit “investigate deployment alignment” or “investigate dependency currency” to queue a supported investigation.</p>
    <button type="button" disabled={busy} onClick={()=>void investigate()} className="rounded border border-cockpit-border px-3 py-2 disabled:opacity-50">Run next executive cycle</button>
    <div className="flex flex-wrap gap-2">{(Object.keys(titles) as Objective[]).map(o=><button type="button" key={o} disabled={busy} onClick={()=>void investigate(o)} className="rounded border border-cockpit-border px-3 py-2 disabled:opacity-50">{busy?"Investigating…":titles[o]}</button>)}</div>
  </section>;
}
