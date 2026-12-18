"use client";
import { useEffect, useState } from "react";
import { decodeCognitiveActivity, type CognitiveActivity as Activity } from "@/lib/operator-foundation";
import styles from "./OperatorFoundation.module.css";

export function CognitiveActivity({ onUnauthorized }: { onUnauthorized: () => void }) {
  const [data, setData] = useState<Activity | null>(null);
  const [state, setState] = useState<"loading" | "received" | "unavailable" | "unauthorized">("loading");
  useEffect(() => {
    let active = true;
    let scheduled: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    async function poll() {
      if (!active) return;
      controller = new AbortController();
      deadline = setTimeout(() => controller?.abort(), 12000);
      try {
        const response = await fetch("/api/brain/cognitive-activity", { cache: "no-store", credentials: "same-origin", redirect: "error", signal: controller.signal });
        if (!active) return;
        if (response.status === 401 || response.status === 403) {
          setData(null); setState("unauthorized"); active = false; onUnauthorized(); return;
        }
        if (!response.ok) throw new Error("Activity unavailable");
        const observation = decodeCognitiveActivity(await response.json());
        if (!active) return;
        setData(observation); setState("received");
      } catch {
        if (active) setState("unavailable");
      } finally {
        clearTimeout(deadline);
        if (active) scheduled = setTimeout(poll, document.hidden ? 20000 : 5000);
      }
    }
    // Keep the essential startup read independent; background observation has
    // its own single-flight budget and begins after the initial polling interval.
    scheduled = setTimeout(poll, document.hidden ? 20000 : 5000);
    return () => { active = false; clearTimeout(scheduled); clearTimeout(deadline); controller?.abort(); };
  }, [onUnauthorized]);
  return <section className={styles.panel} aria-labelledby="cognitive-activity-heading">
    <h2 id="cognitive-activity-heading">Cognitive activity</h2>
    <p>Recorded runtime operations · automatically refreshed · not a live execution heartbeat or private thought stream.</p>
    <p role="status">{state === "loading" ? "Recorded activity refresh scheduled" : state === "received" ? "Latest recorded activity received" : state === "unauthorized" ? "Session unavailable" : "Current observation unavailable; previous records are historical."}</p>
    {data && <><p>Server observation: <time dateTime={data.observedAt}>{data.observedAt}</time>. {data.truncated ? "Latest 50 events only; earlier records omitted." : "Bounded recent event view."}</p>
      <div aria-label="Durable execution observation">
        <h3>Execution ownership and claims</h3>
        {data.execution ? <>
          <p>{data.execution.held ? "Reservation held · worker liveness unverified" : "No reservation held · runtime liveness unverified"}. Generation {data.execution.generation}.</p>
          {data.execution.progress && <div>
            <h4>Latest execution checkpoint</h4>
            <p>{state !== "received" ? "Historical checkpoint · freshness unknown" :
              data.execution.progress.state === "recent_checkpoint" ? "Recent progress at last observation · not proof of ongoing execution" :
              data.execution.progress.state === "stale_checkpoint" ? "Progress stale · execution may be interrupted or waiting" : "Reservation released"}</p>
            <p>{data.execution.progress.phase.replaceAll("_"," ").replaceAll("."," · ")} · checkpoint {data.execution.progress.sequence}</p>
            <time dateTime={data.execution.progress.recordedAt}>{data.execution.progress.recordedAt}</time>
            {data.execution.progress.cycleId && <p>Cycle: <code>{data.execution.progress.cycleId}</code></p>}
            <p>Staged computation checkpoints do not establish committed cognitive changes.</p>
          </div>}
          {data.execution.acquiredAt && <p>Reservation acquired: <time dateTime={data.execution.acquiredAt}>{data.execution.acquiredAt}</time></p>}
          {data.execution.items.length === 0 && <p>No processing or failed claims returned; this does not establish inactivity.</p>}
          {data.execution.truncated && <p>Only the latest 20 unresolved claims are shown.</p>}
          <ul className={styles.records}>{data.execution.items.map(item => <li key={item.id}>
            <strong>{item.status === "processing" ? "Claimed · completion unconfirmed" : "Failed claim · reconciliation required"}</strong>
            <p>Attempt {item.attempts} · <code>{item.id}</code></p>
            {item.claimedAt && <time dateTime={item.claimedAt}>{item.claimedAt}</time>}
          </li>)}</ul>
        </> : <p>Durable execution observation unavailable.</p>}
        <p>Claims and event history are separately observed; neither proves current worker liveness.</p>
      </div>
      {!data.items.length && <p>No matching events returned. This does not establish inactivity.</p>}
      <ol className={styles.records}>{data.items.map(item => <li key={item.id}>
        <strong>{item.summary}</strong> · <time dateTime={item.at}>{item.at}</time>
        <details><summary>Recorded provenance</summary><dl>
          <dt>Event ID</dt><dd><code>{item.id}</code></dd><dt>Type</dt><dd>{item.type}</dd>
          <dt>Aggregate</dt><dd>{item.aggregate}</dd><dt>Correlation</dt><dd>{item.correlation ?? "Not recorded"}</dd>
          <dt>Causation</dt><dd>{item.causation ?? "Not recorded"}</dd>
        </dl></details>
      </li>)}</ol>
    </>}
  </section>;
}
