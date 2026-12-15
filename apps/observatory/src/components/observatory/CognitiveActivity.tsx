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
    void poll();
    return () => { active = false; clearTimeout(scheduled); clearTimeout(deadline); controller?.abort(); };
  }, [onUnauthorized]);
  return <section className={styles.panel} aria-labelledby="cognitive-activity-heading">
    <h2 id="cognitive-activity-heading">Cognitive activity</h2>
    <p>Recorded runtime operations · automatically refreshed · not a live execution heartbeat or private thought stream.</p>
    <p role="status">{state === "loading" ? "Requesting recorded activity" : state === "received" ? "Latest recorded activity received" : state === "unauthorized" ? "Session unavailable" : "Current observation unavailable; previous records are historical."}</p>
    {data && <><p>Server observation: <time dateTime={data.observedAt}>{data.observedAt}</time>. {data.truncated ? "Latest 50 events only; earlier records omitted." : "Bounded recent event view."}</p>
      <p>Running, idle, and waiting states cannot be established from completed event records alone.</p>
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
