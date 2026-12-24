"use client";
import { useEffect, useRef, useState } from "react";
import type { ExecutiveEvent, ExecutiveState, Objective } from "@/lib/executive-model";
type LegacyView={mode?:"legacy";state:ExecutiveState;latest:ExecutiveEvent|null;status?:string;checkpointTicks?:number;commandCount?:number;execution_status?:string};
type AnchoredView={mode:"anchored";status:string;sequence:number;anchored_sequence:number;checkpoint_pending:boolean;reviewed:number;
  tasks:{id:string;kind:string;beliefId:string;status:string;round:number}[];
  assessments:{beliefId:string;status:string;revisionEventDigest:string|null}[]};
type View=LegacyView|AnchoredView;
const titles:Record<Objective,string>={deployment_alignment:"Deployment alignment",dependency_currency:"Dependency currency",repository_default_branch:"Repository default branch",node_lts_alignment:"Node.js LTS alignment"};
function record(value:unknown): value is Record<string,unknown> {return typeof value==="object"&&value!==null&&!Array.isArray(value);}
function count(value:unknown):boolean{return typeof value==="number"&&Number.isSafeInteger(value)&&value>=0;}
function validView(value:unknown): value is View {
  if(!record(value))return false;
  if(value.mode==="anchored")return typeof value.status==="string"&&count(value.sequence)&&count(value.anchored_sequence)&&count(value.reviewed)&&typeof value.checkpoint_pending==="boolean"&&Array.isArray(value.tasks)&&value.tasks.every(t=>record(t)&&typeof t.id==="string"&&typeof t.kind==="string"&&typeof t.beliefId==="string"&&typeof t.status==="string"&&count(t.round))&&Array.isArray(value.assessments)&&value.assessments.every(a=>record(a)&&typeof a.beliefId==="string"&&typeof a.status==="string");
  if(value.mode!==undefined&&value.mode!=="legacy")return false;
  if(value.status!==undefined&&typeof value.status!=="string")return false;
  if(value.commandCount!==undefined&&!count(value.commandCount))return false;
  if(value.checkpointTicks!==undefined&&!count(value.checkpointTicks))return false;
  const s=value.state;
  if(!record(s)||!count(s.completed)||!count(s.sequence)||!record(s.knowledge)||!Object.values(s.knowledge).every(k=>record(k)&&typeof k.objective==="string"&&count(k.revision)&&typeof k.statement==="string"&&typeof k.observedAt==="string"))return false;
  if(s.commandCursor!==undefined&&!count(s.commandCursor))return false;
  if(s.workspace!=null){const w=s.workspace;if(!record(w)||!Array.isArray(w.slots)||!count(w.capacity)||!count(w.sequence)||typeof w.focus!=="string"||!record(w.tasks)||!Object.values(w.tasks).every(t=>record(t)&&typeof t.status==="string"))return false;}
  if(s.investigationPlan!=null){const p=s.investigationPlan;if(!record(p)||!record(p.request)||typeof p.request.goal!=="string"||!Array.isArray(p.request.checks)||!record(p.results)||typeof p.status!=="string")return false;}
  const l=value.latest;
  if(l===null)return true;
  if(!record(l)||typeof l.objective!=="string"||typeof l.decision!=="string"||typeof l.completedAt!=="string")return false;
  if(l.commandBatch!=null&&!Array.isArray(l.commandBatch))return false;
  if(l.evictedAttention!=null&&!Array.isArray(l.evictedAttention))return false;
  if(l.revision!=null&&(!record(l.revision)||typeof l.revision.statement!=="string"))return false;
  if(l.learningResult!=null&&(!record(l.learningResult)||typeof l.learningResult.kind!=="string"))return false;
  if(l.reasoning!=null&&(!record(l.reasoning)||!record(l.reasoning.result)||typeof l.reasoning.result.verdict!=="string"||!Array.isArray(l.reasoning.facts)))return false;
  if(l.memoryContext!=null){const m=l.memoryContext;if(!record(m)||!record(m.objectives)||!count(m.headSequence)||typeof m.historyComplete!=="boolean")return false;const o=m.objectives[l.objective];if(!record(o)||!Array.isArray(o.references))return false;}
  return true;
}
export function CognitiveExecutivePanel() {
  const [data,setData]=useState<View|null>(null);
  const [readAt,setReadAt]=useState<string|null>(null);
  const [readError,setReadError]=useState<string|null>(null);
  const [actionMessage,setActionMessage]=useState<string|null>(null);
  const [busy,setBusy]=useState(false);
  const active=useRef(false);
  const epoch=useRef(0);
  const [goal,setGoal]=useState("");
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
        const v:unknown=await r.json();if(!validView(v))throw Error("Invalid executive ledger response");if(current()){setData(v);setReadAt(new Date().toISOString());setReadError(null);}}
      catch(e){if(current())setReadError(e instanceof Error?e.message:"Executive history unavailable");}
    }
    void load();
    const timer=window.setInterval(()=>{void load();},60000);
    return ()=>{controller.abort();window.clearInterval(timer);};
  },[busy]);
  async function investigate(objective?:Objective, submittedGoal?:string) {
    if(active.current)return;
    active.current=true;epoch.current++;setBusy(true);setActionMessage(null);
    try{const r=await fetch(submittedGoal?"/api/brain/executive?plan=1":"/api/brain/executive",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(submittedGoal?{goal:submittedGoal}:objective?{objective}:{next_cycle:true})});
      const body=await r.json().catch(()=>null);
      if(!r.ok){
        if(submittedGoal&&r.status===400){setActionMessage("Objective unsupported; no plan was accepted.");return;}
        if(submittedGoal&&r.status===429){setActionMessage("Hourly budget used; objective was not accepted.");return;}
        const stages=["checkpoint","executive_read","command_scan","memory_context","evidence_acquisition","event_construction","immutable_event","head_publication","commit_readback"];
        const stage=stages.includes(body?.stage)?" at "+body.stage.replaceAll("_"," "):"";
        setActionMessage(body?.publication==="not_started"
          ?"Investigation stopped"+stage+" before publishing its head. No automatic retry."
          :"Investigation not confirmed"+stage+". Checking the recorded state; no automatic retry.");
        return;
      }
      if(!validView(body))throw Error("invalid_response");
      setData(body);setReadAt(new Date().toISOString());setReadError(null);
      if(submittedGoal&&(body.status==="committed"||body.status==="committed_reconciled"))setGoal(previous=>previous.trim()===submittedGoal?"":previous);
      setActionMessage(body.mode==="anchored"?(body.checkpoint_pending?"Checkpoint reconciliation required.":"Anchored executive state read back: "+String(body.status).replaceAll("_"," ")):body.status==="already_attempted"?"Operator investigation already attempted this hour.":body.status==="concurrent_attempt_committed"?"A concurrent investigation was committed.": "Executive result recorded and read back.");
    }catch{setActionMessage("Investigation response unavailable. Checking the recorded state; no automatic retry.");}
    finally{active.current=false;setBusy(false);}
    // The next effect refreshes the complete authenticated diagnostic immediately.
  }
  return <section aria-label="Cognitive executive" className="mx-auto my-3 w-[calc(100%_-_20px)] max-w-[1180px] min-w-0 rounded-xl border border-cockpit-border bg-cockpit-panel p-3 sm:p-4 space-y-3 text-sm break-words">
    <h2 className="font-semibold text-cockpit-text">COGNITIVE EXECUTIVE</h2>
    <p className="text-cockpit-muted">Scheduled and operator-triggered investigations. Separate from the immutable checkpoint; not a continuous daemon.</p>
    {!data&&!readError&&<p role="status">Reading executive ledger…</p>}
    {readAt&&<p className="text-cockpit-muted">Ledger read at {new Date(readAt).toLocaleString()} · {readError?"last successful read":"verified read; not a new execution"}</p>}
    {readError&&<p role="status" className="text-cockpit-muted">Diagnostic refresh failed: {readError}{data?" · showing last verified read":""}</p>}
    {actionMessage&&<p role="status" className="text-cockpit-muted">{actionMessage}</p>}
    {data&&data.mode!=="anchored"&&<><p>{data.state.completed} evidence-complete investigations · {data.state.sequence} recorded attempts</p>
      <p>Command cursor: {data.state.commandCursor??0}{data.commandCount!==undefined?` / ${data.commandCount} durable commands`:""}</p>
      {data.checkpointTicks!==undefined&&<p>Verified historical checkpoint: {data.checkpointTicks} cycles (immutable)</p>}
      {!data.latest&&<p>No committed executive attempt has been observed.</p>}
      <details className="space-y-2"><summary className="cursor-pointer min-h-11 py-3">Investigation history and workspace</summary>
      {data.state.workspace&&<div className="rounded border border-cockpit-border p-2 space-y-1"><strong>Persistent cognitive workspace</strong>
        <p>{data.state.workspace.slots.length}/{data.state.workspace.capacity} attention slots · {titles[data.state.workspace.focus]}</p>
        <p>Last committed workspace sequence: {data.state.workspace.sequence}</p>
        <p>{Object.entries(data.state.workspace.tasks).map(([key,task])=>titles[key as Objective]+": "+task.status.replaceAll("_"," ")).join(" · ")}</p>
        <p>Evicted attention references remain in the underlying memory ledger.</p></div>}
      
      {data.latest&&<div className="space-y-1"><strong>Last recorded investigation: {titles[data.latest.objective]}</strong><p>Recorded decision: {data.latest.decision==="abstain"?"Insufficient evidence":data.latest.decision}</p>
        {data.latest.commandBatch&&<p>{data.latest.commandBatch.length} command records evaluated for supported investigation intent.</p>}
        <p className="break-words">{data.latest.revision?.statement??"No knowledge revision was made."}</p>
        {data.latest.learningResult&&<p>Learning outcome: {data.latest.learningResult.kind.replaceAll("_"," ")}</p>}
        {data.latest.reasoning&&<p>Logical evaluation: {data.latest.reasoning.result.verdict} · {data.latest.reasoning.facts.length} attributed facts · {data.latest.evictedAttention?.length??0} attention references evicted</p>}
        {data.latest.memoryContext&&<p>Verified read context: {data.latest.memoryContext.objectives[data.latest.objective].references.length} historical references · predecessor sequence {data.latest.memoryContext.headSequence} · {data.latest.memoryContext.historyComplete?"complete observed ancestry":"bounded ancestry"}</p>}
        <small>Completed {data.latest.completedAt} · not a current probe</small></div>}
      {Object.values(data.state.knowledge).map(k=><div key={k.objective} className="rounded border border-cockpit-border p-2 break-words"><strong>{titles[k.objective]} · revision {k.revision}</strong><p>{k.statement}</p><small>Observed {k.observedAt} · historical finding, not live status</small></div>)}
      </details></>}
    {data?.mode!=="anchored"&&data?.state.investigationPlan&&<p>Investigation: {data.state.investigationPlan.request.goal} · {data.state.investigationPlan.status} · {Object.keys(data.state.investigationPlan.results).length}/{data.state.investigationPlan.request.checks.length} checks complete</p>}
    {data?.mode!=="anchored"&&<><label className="block">Investigation objective<input className="block w-full min-w-0 rounded border border-cockpit-border bg-cockpit-panel p-2 text-base" value={goal} maxLength={240} onChange={e=>setGoal(e.target.value)} placeholder="Verify default branch is main and node lts alignment"/></label>
    <button type="button" disabled={busy||!data||!!readError||!goal.trim()} onClick={()=>void investigate(undefined,goal.trim())} className="rounded border border-cockpit-border px-3 py-2">Compile and execute objective</button>
    <p>In Inspect or Solve mode, submit “investigate deployment alignment” or “investigate dependency currency” to queue a supported investigation.</p></>}
    {data?.mode==="anchored"&&<>
      <p>{data.reviewed} anchored evidence reviews · {data.anchored_sequence}/{data.sequence} anchored events</p>
      <p role="status">{data.checkpoint_pending?"Checkpoint reconciliation required":data.status.replaceAll("_"," ")}</p>
      <p>Historical confidence is preserved; assessments describe evidence reviews, not independently established truth.</p>
      {data.tasks.slice(0,8).map(task=><div key={task.id} className="rounded border border-cockpit-border p-2 break-words">
        <strong>{task.kind.replaceAll("_"," ")} · round {task.round}</strong><p>{task.status.replaceAll("_"," ")}</p>
        <small>{task.beliefId}</small></div>)}
      {data.assessments.slice(0,8).map(a=><div key={a.beliefId} className="rounded border border-cockpit-border p-2 break-words">
        <strong>{a.beliefId}</strong><p>{a.status.replaceAll("_"," ")}</p></div>)}
    </>}
    <button type="button" disabled={busy||!data||!!readError} onClick={()=>void investigate()} className="rounded border border-cockpit-border px-3 py-2 disabled:opacity-50">Run next executive cycle</button>
    {data?.mode!=="anchored"&&<div className="flex flex-wrap gap-2">{(Object.keys(titles) as Objective[]).map(o=><button type="button" key={o} disabled={busy||!data||!!readError} onClick={()=>void investigate(o)} className="rounded border border-cockpit-border px-3 py-2 disabled:opacity-50">{busy?"Investigating…":titles[o]}</button>)}</div>}
  </section>;
}
