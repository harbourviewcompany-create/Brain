"use client";
import { useState } from "react";
import { observedCorrelation, type FlightRecorder } from "@/lib/atlas-flight-recorder";
import styles from "./Atlas.module.css";

const PAGE_SIZE=20;
const labels = {
  initial:"First observed window", overlap:"Shared event IDs observed", "unproven-gap":"Continuity unproven — no shared IDs",
  "empty-window":"Empty observation window — continuity unproven", "context-reset":"Observation context changed — recorder reset",
  conflict:"Observation rejected — event identity conflict or reversed receipt", interrupted:"Read interrupted — continuity unproven",
} as const;
export function FlightRecorderPanel({ recorder }: {recorder:FlightRecorder}) {
  const [expanded,setExpanded]=useState(false);
  const [page,setPage]=useState(0);
  const [selected,setSelected]=useState<string|null>(null);
  const selectedEvent=recorder.events.find(event=>event.row.id===selected);
  const events=selectedEvent ? observedCorrelation(recorder,selectedEvent.row.id) : recorder.events;
  const lastPage=Math.max(0,Math.ceil(events.length/PAGE_SIZE)-1);
  const actualPage=Math.min(page,lastPage);
  const rows=events.slice(actualPage*PAGE_SIZE,(actualPage+1)*PAGE_SIZE);
  return <section className={styles.status} aria-label="Cognitive flight recorder">
    <p className={styles.kicker}>SESSION EVIDENCE / NOT A DURABLE LEDGER</p>
    <h3>Cognitive Flight Recorder</h3>
    <p role="status">{labels[recorder.continuity]}</p>
    <p>{recorder.events.length} retained observed events · {recorder.receipts.length} retained receipts · {recorder.discarded} discarded by retention limits · {recorder.conflicts} rejected identity or receipt conflicts.</p>
    <p>Source completeness, runtime identity and uninterrupted execution are not established. Event segments indicate observation boundaries, not cognitive phases. Correlation is not causation. Data clears when the session is hidden or closed.</p>
    <button type="button" aria-expanded={expanded} onClick={()=>setExpanded(value=>!value)}>{expanded?"Hide session evidence":"Explore session evidence"}</button>
    {expanded && <div className={styles.records}>
      <h4>Recent receipt boundaries</h4>
      <ul>{recorder.receipts.slice(-5).reverse().map((item,index)=><li key={item.at+":"+index}>{item.at} · {labels[item.continuity]} · {item.count} received / {item.overlap} shared IDs</li>)}</ul>
      {selectedEvent && <div><p>Reported correlation within segment {selectedEvent.segment}: {String(selectedEvent.row.fields.correlation_id ?? "not reported")}</p><button type="button" onClick={()=>{setSelected(null);setPage(0);}}>Show all retained events</button></div>}
      {events.length===0 && <p>No retained event records.</p>}
      {rows.map(item=><article className={styles.record} key={item.row.id}>
        <h4>{String(item.row.fields.event_type)}</h4>
        <p>{String(item.row.fields.occurred_at)} · Observation segment {item.segment}</p>
        <p>Event ID: {item.row.id}</p>
        <p>First receipt: {item.firstReceipt} · Last receipt: {item.lastReceipt}</p>
        {typeof item.row.fields.aggregate_id==="string" && <p>Aggregate: {item.row.fields.aggregate_id}</p>}
        {typeof item.row.fields.correlation_id==="string" && item.row.fields.correlation_id.trim() && <button type="button" onClick={()=>{setSelected(item.row.id);setPage(0);}}>Inspect reported correlation</button>}
      </article>)}
      {lastPage>0 && <nav aria-label="Flight recorder pages" className={styles.sources}>
        <button type="button" disabled={actualPage===0} onClick={()=>setPage(actualPage-1)}>Previous</button>
        <span>Page {actualPage+1} of {lastPage+1}</span>
        <button type="button" disabled={actualPage===lastPage} onClick={()=>setPage(actualPage+1)}>Next</button>
      </nav>}
    </div>}
  </section>;
}
