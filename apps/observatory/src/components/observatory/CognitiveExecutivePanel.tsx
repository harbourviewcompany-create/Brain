"use client";
import { useEffect, useState } from "react";
import type { ExecutiveEvent, ExecutiveState, Objective } from "@/lib/executive-model";
type View={state:ExecutiveState;latest:ExecutiveEvent|null;status?:string;checkpointTicks?:number;commandCount?:number;execution_status?:string};
const titles:Record<Objective,string>={deployment_alignment:"Deployment alignment",dependency_currency:"Dependency currency",repository_default_branch:"Repository default branch",node_lts_alignment:"Node.js LTS alignment"};
export function CognitiveExecutivePanel() {
  const [data,setData]=useState<View|null>(null);
  const [error,setError]=useState<string|null>(null);
  const [busy,setBusy]=useState(false);
  const [goal,setGoal]=useState("");
  async function submitGoal(){if(busy||!goal.trim())return;setBusy(true);setError(null);try{const r=await fetch("/api/brain/executive?plan=1",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({goal})});if(!r.ok)throw Error(r.status===429?"Hourly budget used; objective was not accepted.":"Objective unsupported or plan commit unconfirmed.");setData(await r.json() as View);setGoal("");}catch(e){setError(e instanceof Error?e.message:"Plan unavailable");}finally{setBusy(false);}}
  useEffect(()=>{
    const controller=new AbortController();
    async function load(){
      try{const r=await fetch("/api/brain/executive?diagnostics=1",{cache:"no-store",signal:controller.signal});
        if(!r.ok){const body=await r.json().catch(()=>null);throw Error(typeof body?.detail==="string"?body.detail:"Executive history unavailable");}
        const v=await r.json() as View;if(!controller.signal.aborted){setData(v);setError(null);}}
      catch(e){if(!controller.signal.aborted){setError(e instanceof Error?e.message:"Executive history unavailable");setData(null);}}
    }
    void load();
    const timer=window.setInterval(()=>{void load();},60000);
    return ()=>{controller.abort();window.clearInterval(timer);};
  },[]);
  async function investigate(objective?:Objective) {
    if(busy)return;setBusy(true);setError(null);
    try{const r=await fetch("/api/brain/executive",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(objective?{objective}:{next_cycle:true})});
      if(!r.ok)throw Error("Investigation not confirmed; retry later.");
      setData(await r.json() as View);
    }catch(e){setError(e instanceof Error?e.message:"Investigation unavailable");}finally{setBusy(false);}
  }
  return <section aria-label="Cognitive executive" className="rounded-xl border border-cockpit-border bg-cockpit-panel p-4 space-y-3 text-sm">
    <h2 className="font-semibold text-cockpit-text">COGNITIVE EXECUTIVE</h2>
    <p className="text-cockpit-muted">Evidence-linked investigation · historical memory remains immutable. Scheduled and operator-triggered execution, not a continuous daemon.</p>
    {error&&<p role="status" className="text-cockpit-muted">{error}</p>}
    {data&&<><p>{data.state.completed} evidence-complete investigations · {data.state.sequence} recorded attempts</p>
      <p>Command cursor: {data.state.commandCursor??0}{data.commandCount!==undefined?` / ${data.commandCount} durable commands`:""}</p>
      {data.checkpointTicks!==undefined&&<p>Verified historical checkpoint: {data.checkpointTicks} cycles (immutable)</p>}
      {!data.latest&&<p>No committed executive attempt has been observed.</p>}
      {data.state.workspace&&<div className="rounded border border-cockpit-border p-2 space-y-1"><strong>Persistent cognitive workspace</strong>
        <p>{data.state.workspace.slots.length}/{data.state.workspace.capacity} attention slots · {titles[data.state.workspace.focus]}</p>
        <p>Last committed workspace sequence: {data.state.workspace.sequence}</p>
        <p>{Object.entries(data.state.workspace.tasks).map(([key,task])=>titles[key as Objective]+": "+task.status.replaceAll("_"," ")).join(" · ")}</p>
        <p>Evicted attention references remain in the underlying memory ledger.</p></div>}
      {data.status==="already_attempted"&&<p>Operator investigation already attempted this hour.</p>}
      {data.latest&&<div className="space-y-1"><strong>{titles[data.latest.objective]}</strong><p>Decision: {data.latest.decision==="abstain"?"Insufficient evidence":data.latest.decision}</p>
        {data.latest.commandBatch&&<p>{data.latest.commandBatch.length} command records evaluated for supported investigation intent.</p>}
        <p className="break-words">{data.latest.revision?.statement??"No knowledge revision was made."}</p>
        {data.latest.learningResult&&<p>Learning outcome: {data.latest.learningResult.kind.replaceAll("_"," ")}</p>}
        {data.latest.reasoning&&<p>Logical evaluation: {data.latest.reasoning.result.verdict} · {data.latest.reasoning.facts.length} attributed facts · {data.latest.evictedAttention?.length??0} attention references evicted</p>}
        {data.latest.memoryContext&&<p>Verified read context: {data.latest.memoryContext.objectives[data.latest.objective].references.length} historical references · predecessor sequence {data.latest.memoryContext.headSequence} · {data.latest.memoryContext.historyComplete?"complete observed ancestry":"bounded ancestry"}</p>}
        <small>{data.latest.completedAt}</small></div>}
      {Object.values(data.state.knowledge).map(k=><div key={k.objective} className="rounded border border-cockpit-border p-2 break-words"><strong>{titles[k.objective]} · revision {k.revision}</strong><p>{k.statement}</p><small>{k.observedAt}</small></div>)}</>}
    {data?.state.investigationPlan&&<p>Investigation: {data.state.investigationPlan.request.goal} · {data.state.investigationPlan.status} · {Object.keys(data.state.investigationPlan.results).length}/{data.state.investigationPlan.request.checks.length} checks complete</p>}
    <label className="block">Investigation objective<input className="block w-full rounded border border-cockpit-border bg-cockpit-panel p-2" value={goal} maxLength={240} onChange={e=>setGoal(e.target.value)} placeholder="Verify default branch is main and node lts alignment"/></label>
    <button type="button" disabled={busy||!goal.trim()} onClick={()=>void submitGoal()} className="rounded border border-cockpit-border px-3 py-2">Compile and execute objective</button>
    <p>In Inspect or Solve mode, submit “investigate deployment alignment” or “investigate dependency currency” to queue a supported investigation.</p>
    <button type="button" disabled={busy} onClick={()=>void investigate()} className="rounded border border-cockpit-border px-3 py-2 disabled:opacity-50">Run next executive cycle</button>
    <div className="flex flex-wrap gap-2">{(Object.keys(titles) as Objective[]).map(o=><button type="button" key={o} disabled={busy} onClick={()=>void investigate(o)} className="rounded border border-cockpit-border px-3 py-2 disabled:opacity-50">{busy?"Investigating…":titles[o]}</button>)}</div>
  </section>;
}
