"use client";
import { useEffect, useState } from "react";
import type { ExecutiveEvent, ExecutiveState, Objective } from "@/lib/executive-model";
type LegacyView={mode?:"legacy";state:ExecutiveState;latest:ExecutiveEvent|null;status?:string};
type AnchoredView={mode:"anchored";status:string;sequence:number;anchored_sequence:number;checkpoint_pending:boolean;reviewed:number;
  tasks:{id:string;kind:string;beliefId:string;status:string;round:number}[];
  assessments:{beliefId:string;status:string;revisionEventDigest:string|null}[]};
type View=LegacyView|AnchoredView;
const titles:Record<Objective,string>={deployment_alignment:"Deployment alignment",dependency_currency:"Dependency currency"};
export function CognitiveExecutivePanel() {
  const [data,setData]=useState<View|null>(null);
  const [error,setError]=useState<string|null>(null);
  const [busy,setBusy]=useState(false);
  useEffect(()=>{
    const controller=new AbortController();
    async function load(){
      try{const r=await fetch("/api/brain/executive",{cache:"no-store",signal:controller.signal});
        if(!r.ok)throw Error("Executive history unavailable");
        const v=await r.json() as View;if(!controller.signal.aborted){setData(v);setError(null);}}
      catch{if(!controller.signal.aborted)setError("Executive history unavailable");}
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
    {data&&data.mode!=="anchored"&&<><p>{data.state.completed} evidence-complete investigations · {data.state.sequence} recorded attempts</p>
      <p>Command cursor: {data.state.commandCursor??0}</p>
      {data.status==="already_attempted"&&<p>Operator investigation already attempted this hour.</p>}
      {data.latest&&<div className="space-y-1"><strong>{titles[data.latest.objective]}</strong><p>Decision: {data.latest.decision==="abstain"?"Insufficient evidence":data.latest.decision}</p>
        {data.latest.commandBatch&&<p>{data.latest.commandBatch.length} command records evaluated for supported investigation intent.</p>}
        <p className="break-words">{data.latest.revision?.statement??"No knowledge revision was made."}</p><small>{data.latest.completedAt}</small></div>}
      {Object.values(data.state.knowledge).map(k=><div key={k.objective} className="rounded border border-cockpit-border p-2 break-words"><strong>{titles[k.objective]} · revision {k.revision}</strong><p>{k.statement}</p><small>{k.observedAt}</small></div>)}</>}
    {data?.mode==="anchored"?<>
      <p>{data.reviewed} anchored evidence reviews · {data.anchored_sequence}/{data.sequence} anchored events</p>
      <p role="status">{data.checkpoint_pending?"Checkpoint reconciliation required":data.status.replaceAll("_"," ")}</p>
      <p>Historical confidence is preserved; assessments describe evidence reviews, not independently established truth.</p>
      {data.tasks.slice(0,8).map(task=><div key={task.id} className="rounded border border-cockpit-border p-2 break-words">
        <strong>{task.kind.replaceAll("_"," ")} · round {task.round}</strong><p>{task.status.replaceAll("_"," ")}</p>
        <small>{task.beliefId}</small></div>)}
      {data.assessments.slice(0,8).map(a=><div key={a.beliefId} className="rounded border border-cockpit-border p-2 break-words">
        <strong>{a.beliefId}</strong><p>{a.status.replaceAll("_"," ")}</p></div>)}
    </>:<p>In Inspect or Solve mode, submit “investigate deployment alignment” or “investigate dependency currency” to queue a supported investigation.</p>}
    <button type="button" disabled={busy} onClick={()=>void investigate()} className="rounded border border-cockpit-border px-3 py-2 disabled:opacity-50">Run next executive cycle</button>
    {data?.mode!=="anchored"&&<div className="flex flex-wrap gap-2">{(Object.keys(titles) as Objective[]).map(o=><button type="button" key={o} disabled={busy} onClick={()=>void investigate(o)} className="rounded border border-cockpit-border px-3 py-2 disabled:opacity-50">{busy?"Investigating…":titles[o]}</button>)}</div>}
  </section>;
}
