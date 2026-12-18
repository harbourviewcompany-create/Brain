"use client";
import { useEffect, useState } from "react";
import { ATLAS_SOURCES, observationAge, validateObservation, compareObservationWindows, chronologicalRows, type WindowComparison, type AtlasSource, type Observation } from "@/lib/atlas-contract";
import styles from "./Atlas.module.css";
import { emptyFlightRecorder, interruptFlightRecorder, recordFlightWindow, type FlightRecorder } from "@/lib/atlas-flight-recorder";
import { FlightRecorderPanel } from "./FlightRecorderPanel";

const sections = [
  { title: "Atlas", description: "Observed functional surfaces, not a model of consciousness.", sources: ["health", "runner", "signals", "curiosity"] },
  { title: "Chronicle", description: "Recorded learning events in the current response, not private reasoning.", sources: ["events"] },
  { title: "Knowledge", description: "Search the received belief and evidence records. Historical completeness is not certified.", sources: ["beliefs", "evidence", "sources"] },
  { title: "Laboratory", description: "Reported predictions and outcomes; no invented intelligence scores.", sources: ["predictions", "outcomes"] },
  { title: "Mission", description: "Observe approval records. Command submission and cancellation are not enabled.", sources: ["approvals", "curiosity"] },
  { title: "Integrity", description: "Receipt age is not upstream event freshness or independent liveness.", sources: ["health", "runner", "sources"] },
] as const satisfies readonly { title: string; description: string; sources: readonly AtlasSource[] }[];

type ReadState = { value: Observation | null; error: string | null; loading: boolean; comparison?: WindowComparison; recorder?: FlightRecorder };
export function Atlas() {
  const [section, setSection] = useState(0);
  const [source, setSource] = useState<AtlasSource>("health");
  const [reads, setReads] = useState<Partial<Record<AtlasSource, ReadState>>>({});
  const [query, setQuery] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [now, setNow] = useState(0);
  const [signedOut, setSignedOut] = useState(false);
  useEffect(() => {
    let disposed = false;
    let epoch = 0;
    let suspended = false;
    let resumeRequested = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    async function poll() {
      if (disposed || signedOut || suspended || document.hidden || controller) return;
      if (timer) { clearTimeout(timer); timer=undefined; }
      const readEpoch=epoch;
      const active = new AbortController();
      controller = active;
      const deadline = setTimeout(() => active.abort(), 10000);
      setReads(prev => ({ ...prev, [source]: { value: prev[source]?.value ?? null, error: null, loading: true, comparison: prev[source]?.comparison, recorder: prev[source]?.recorder } }));
      try {
        const response = await fetch("/api/atlas/" + source, { cache: "no-store", signal: active.signal, credentials: "same-origin" });
        if (disposed || suspended || document.hidden || readEpoch!==epoch) return;
        if(active.signal.aborted) throw Error("Read timed out.");
        if (response.status === 401 || response.status === 403) { suspended=true; epoch++; setSignedOut(true); setReads({}); return; }
        if (!response.ok) throw Error(response.status === 503 ? "Verified read authority or operator configuration unavailable." : "Observation unavailable or rejected.");
        const value = validateObservation(source, await response.json());
        if (!disposed && !suspended && !document.hidden && readEpoch===epoch) {
          if(active.signal.aborted) throw Error("Read timed out.");
          setNow(Date.now());
          setReads(prev => {
            const previous=prev[source];
            const recorder=source==="events" ? recordFlightWindow(previous?.recorder ?? emptyFlightRecorder(),value) : undefined;
            if(recorder?.continuity==="conflict") return {...prev,[source]:{value:previous?.value ?? null,error:"Conflicting event observation rejected; last accepted window retained.",loading:false,recorder}};
            return {...prev,[source]:{value,error:null,loading:false,comparison:compareObservationWindows(previous?.value ?? null,value),recorder}};
          });
        }
      } catch (error) {
        if (!disposed && !suspended && !document.hidden && readEpoch===epoch) {
          setNow(Date.now());
          setReads(prev=>{const previous=prev[source];return {...prev,[source]:{value:previous?.value ?? null,error:active.signal.aborted ? "Read timed out." : error instanceof Error ? error.message : "Read failed.",loading:false,comparison:previous?.comparison,recorder:previous?.recorder ? interruptFlightRecorder(previous.recorder) : undefined}};});
        }
      } finally {
        clearTimeout(deadline);
        controller = undefined;
        if (!disposed && !suspended && !document.hidden) { timer=setTimeout(poll,resumeRequested ? 0 : 15000); resumeRequested=false; }
      }
    }
    const clearSession = () => { epoch++; suspended=true; resumeRequested=false; if(timer) clearTimeout(timer); controller?.abort(); setReads({}); };
    const resume = () => { if(disposed || signedOut || document.hidden) return; suspended=false; setNow(Date.now()); if(controller) resumeRequested=true; else void poll(); };
    function visible() { if(document.hidden) clearSession(); else resume(); }
    if (!signedOut) void poll();
    const restoreSession = (event: PageTransitionEvent) => { if(event.persisted) resume(); };
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("pagehide",clearSession);
    window.addEventListener("pageshow",restoreSession);
    return () => { disposed = true; if (timer) clearTimeout(timer); controller?.abort(); document.removeEventListener("visibilitychange", visible); window.removeEventListener("pagehide",clearSession); window.removeEventListener("pageshow",restoreSession); };
  }, [source, refresh, signedOut]);
  const current = reads[source];
  const value = signedOut ? null : current?.value;
  const rows = (value ? chronologicalRows(value) : []).filter(row => !query.trim() || [row.id, ...Object.values(row.fields)].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  const chooseSource = (next: AtlasSource) => {
    if(source==="events" && next!=="events") setReads(prev=>prev.events?.recorder ? {...prev,events:{...prev.events,recorder:interruptFlightRecorder(prev.events.recorder)}} : prev);
    setSource(next); setQuery("");
  };
  const chooseSection = (index: number) => { setSection(index); chooseSource(sections[index].sources[0]); };
  return (
    <main className={styles.atlas}>
      <header className={styles.header}>
        <div><p className={styles.kicker}>BRAIN / OBSERVATORY 20</p><h1>Cognitive Atlas</h1><p>Evidence before interpretation.</p></div>
        <div className={styles.badge}>READ ONLY<br/>RELEASE HOLD</div>
      </header>
      <nav aria-label="Atlas sections" className={styles.nav}>{sections.map((item, i) => <button key={item.title} type="button" aria-current={section === i ? "page" : undefined} onClick={() => chooseSection(i)}>{item.title}</button>)}</nav>
      <section className={styles.panel} aria-labelledby="section-title">
        <p className={styles.kicker}>0{section + 1} / OBSERVATION</p>
        <h2 id="section-title">{sections[section].title}</h2><p>{sections[section].description}</p>
        <div className={styles.sources} aria-label="Observation sources">{sections[section].sources.map(item => <button key={item} type="button" aria-pressed={source === item} onClick={() => chooseSource(item)}>{ATLAS_SOURCES[item].label}</button>)}</div>
        <div className={styles.toolbar}><label>Search received records<input type="search" value={query} maxLength={200} onChange={event => setQuery(event.target.value)} /></label><button type="button" disabled={signedOut || current?.loading} onClick={() => setRefresh(n => n + 1)}>Refresh</button></div>
        <div className={styles.status} role="status" aria-live="polite">
          {signedOut ? <><strong>Session expired</strong><a href="/login?next=%2Fatlas">Sign in again</a></> : <>
            <strong>{current?.error ? (value ? "Previous observation — read failed" : "Unavailable") : current?.loading ? "Reading" : value ? (value.origin === "historical-snapshot" ? "Historical snapshot — not live" : observationAge(value, now)) : "Not observed"}</strong>
            {current?.error && <p>{current.error}</p>}
            {value && <p>Received {value.receivedAt} · endpoint /{value.endpoint} · {value.totalInResponse} records in response{value.truncated || value.nextCursorPresent ? " · partial view" : ""}. {value.origin === "historical-snapshot" ? "Pinned snapshot digest: " + value.snapshotSha256 + ". No claim of current execution or complete history." : "Upstream age and historical authority unverified."}</p>}
          </>}
        </div>
        {value && current?.comparison?.status === "compared" && <aside className={styles.status} aria-label="Observed window comparison"><strong>Change since previous receipt</strong><p>{current.comparison.newlySeen} newly visible · {current.comparison.changed} changed projections · {current.comparison.noLongerVisible} no longer visible · {current.comparison.unchanged} unchanged.</p><p>Window comparison only. No claim of creation, deletion, uninterrupted execution, or complete ledger coverage.</p></aside>}
        {value && current?.comparison?.status === "incompatible" && <p role="status">Observation context changed; windows were not compared.</p>}
        {!signedOut && source==="events" && current?.recorder && <FlightRecorderPanel key={current.recorder.context ?? "unobserved"} recorder={current.recorder}/>}
        {value && <div className={styles.records}>
          {rows.length === 0 && <p>{query.trim() ? "No matching received records." : "The source returned an empty collection."}</p>}
          {rows.map(row => <article key={row.id} className={styles.record}><h3>{row.id}</h3><dl>{Object.entries(row.fields).map(([key, field]) => <div key={key}><dt>{key.replaceAll("_", " ")}</dt><dd>{field === null ? "Not reported" : String(field)}</dd></div>)}</dl></article>)}
        </div>}
      </section>
      <footer className={styles.footer}>No simulated cognition. No memory writes. Observation contracts v1 · Physical-device and source certification outstanding.</footer>
    </main>
  );
}
