"use client";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { observe, decodeKeyedReceipt, SIGNAL_KEY_PATTERN, ReadFailure, type Surface, type Observation, type Receipt } from "@/lib/operator-foundation";
import styles from "./OperatorFoundation.module.css";
import { CognitiveActivity } from "./CognitiveActivity";

const SECTIONS: { id: Surface; name: string }[] = [
  { id: "health", name: "Runtime" }, { id: "beliefs", name: "Beliefs" },
  { id: "evidence", name: "Evidence" }, { id: "working-memory", name: "Memory" },
  { id: "predictions", name: "Predictions" }, { id: "outcomes", name: "Outcomes" },
  { id: "learning-events", name: "Learning" }, { id: "signals", name: "Signals" },
];
type Cached = { observation: Observation; at: string };
type ReadState = { surface: Surface; status: "loading" | "current" | "unavailable" | "session"; detail?: string };
const READ_MS = 12000;
const COMMAND_MS = 15000;

export function OperatorFoundation() {
  const [surface, setSurface] = useState<Surface>("health");
  const [revision, setRevision] = useState(0);
  const [cache, setCache] = useState<Partial<Record<Surface, Cached>>>({});
  const [read, setRead] = useState<ReadState>({ surface: "health", status: "loading" });
  const [command, setCommand] = useState("");
  const [mode, setMode] = useState("solve");
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [commandState, setCommandState] = useState<"idle" | "sending" | "acknowledged" | "unknown" | "rejected">("idle");
  const [recoveryKey, setRecoveryKey] = useState("");
  const [lookupState, setLookupState] = useState("");
  const [lookingUp, setLookingUp] = useState(false);
  const attempt = useRef<{ key: string; body: string } | null>(null);
  const lookupBusy = useRef(false);
  const [logoutError, setLogoutError] = useState(false);
  const [sessionLost, setSessionLost] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const sending = useRef(false);
  // Synchronous fence: an already-running request must not repopulate a revoked session.
  const sessionInvalid = useRef(false);
  const invalidateSession = useCallback(() => {
    sessionInvalid.current = true;
    setSessionLost(true);
    setCache({});
    setReceipt(null);
    setCommand("");
    attempt.current = null;
    setRecoveryKey("");
    setLookupState("");
  }, []);

  useEffect(() => {
    if (sessionLost || sessionInvalid.current) return;
    const controller = new AbortController();
    let active = true;
    const timer = setTimeout(() => controller.abort(), READ_MS);
    setRead({ surface, status: "loading" });
    void observe(surface, controller.signal).then((observation) => {
      if (!active || sessionInvalid.current) return;
      setCache((previous) => ({ ...previous, [surface]: { observation, at: new Date().toISOString() } }));
      setRead({ surface, status: "current" });
    }).catch((error: unknown) => {
      if (!active || sessionInvalid.current) return;
      const status = error instanceof ReadFailure ? error.status : null;
      setRead({ surface, status: status === 401 ? "session" : "unavailable",
        detail: status === 401 ? "Your session has expired or is not authorized." :
          status === 503 ? "The runtime or operator configuration is unavailable." :
          controller.signal.aborted ? "Observation timed out." : "The response was unavailable or invalid." });
      if (status === 401) invalidateSession();
    }).finally(() => clearTimeout(timer));
    return () => { active = false; clearTimeout(timer); controller.abort(); };
  }, [surface, revision, sessionLost, invalidateSession]);

  async function send(retry: boolean) {
    if (sending.current || lookupBusy.current || signingOut || sessionInvalid.current || sessionLost) return;
    if (retry) {
      if (commandState !== "unknown" || !attempt.current) return;
    } else {
      if (!command.trim() || commandState === "unknown") return;
      const key = crypto.randomUUID();
      attempt.current = { key, body: JSON.stringify({ content: command.trim(), claim: command.trim(), source_key: "operator",
        metadata: { operator_command: true, command_mode: mode, ui_surface: "operator_foundation" },
        process_now: false, idempotency_key: key }) };
      setRecoveryKey(key);
      setLookupState("");
    }
    const original = attempt.current;
    if (!original) return;
    sending.current = true;
    setCommandState("sending");
    setReceipt(null);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), COMMAND_MS);
    try {
      // Never send to the legacy route: older runtimes can ignore a key.
      const response = await fetch("/api/brain/signals/keyed", {
        method: "POST", credentials: "same-origin", redirect: "error", cache: "no-store", signal: controller.signal,
        headers: { "content-type": "application/json" }, body: original.body,
      });
      if (sessionInvalid.current) { setCommandState("unknown"); return; }
      if (response.status === 401) { invalidateSession(); setCommandState(retry ? "unknown" : "rejected"); return; }
      if (!retry && [400, 403, 404, 405, 422].includes(response.status)) {
        setCommandState("rejected"); attempt.current = null; return;
      }
      if (!response.ok) throw new Error("Command outcome unconfirmed");
      const acknowledgement = decodeKeyedReceipt(await response.json(), original.key);
      if (sessionInvalid.current) { setCommandState("unknown"); return; }
      setReceipt(acknowledgement);
      setCommandState("acknowledged");
      attempt.current = null;
      setCommand("");
    } catch { setCommandState("unknown"); }
    finally { clearTimeout(timer); sending.current = false; }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await send(false);
  }
  async function lookup() {
    if (lookupBusy.current || sending.current || signingOut || sessionInvalid.current || sessionLost ||
        !SIGNAL_KEY_PATTERN.test(recoveryKey.trim())) return;
    const key = recoveryKey.trim().toLowerCase();
    lookupBusy.current = true;
    setLookingUp(true);
    setLookupState("Looking up durable receipt…");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), READ_MS);
    try {
      const response = await fetch("/api/brain/signals/keyed/" + key, {
        credentials: "same-origin", redirect: "error", cache: "no-store", signal: controller.signal,
      });
      if (sessionInvalid.current) return;
      if (response.status === 401) { invalidateSession(); return; }
      if (response.status === 404) {
        setLookupState("Receipt not found by this lookup. This does not prove non-acceptance.");
        return;
      }
      if (!response.ok) throw new Error("Lookup unavailable");
      const found = decodeKeyedReceipt(await response.json(), key);
      if (sessionInvalid.current) return;
      setLookupState("Durable receipt: " + found.status + ". ID: " + found.id);
      if (attempt.current?.key === key) {
        setReceipt(found); setCommandState("acknowledged"); setCommand(""); attempt.current = null;
      }
    } catch { if (!sessionInvalid.current) setLookupState("Receipt lookup unavailable; outcome remains unconfirmed."); }
    finally { clearTimeout(timer); lookupBusy.current = false; setLookingUp(false); }
  }
  async function signOut() {
    if (signingOut || sending.current || lookupBusy.current) return;
    setLogoutError(false);
    setSigningOut(true);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const response = await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin", redirect: "error", signal: controller.signal, cache: "no-store" });
      if (!response.ok) throw new Error("Sign-out unconfirmed");
      invalidateSession();
      window.location.assign("/login");
    } catch { setLogoutError(true); }
    finally { clearTimeout(timer); setSigningOut(false); }
  }
  const current = cache[surface];
  const status = sessionLost ? "session" : read.surface === surface ? read.status : "loading";
  const selected = SECTIONS.find((item) => item.id === surface);
  const unavailable = status === "unavailable" || status === "session";
  return (
    <main className={styles.shell}>
      <header className={styles.header}>
        <div><p className={styles.kicker}>BRAIN / OPERATOR CONSOLE</p><h1>Brain Observatory</h1><p>Essential controls · observed runtime data</p></div>
        <button type="button" onClick={signOut} disabled={signingOut || lookingUp || commandState === "sending"}>{signingOut ? "Signing out" : "Sign out"}</button>
      </header>
      {logoutError && <p role="alert">Sign-out could not be confirmed. Try again.</p>}
      {!sessionLost && <CognitiveActivity onUnauthorized={invalidateSession} />}
      <section className={styles.panel} aria-labelledby="command-heading">
        <h2 id="command-heading">Command intake</h2>
        <form onSubmit={submit}>
          <label htmlFor="foundation-command">Command the Brain</label>
          <textarea id="foundation-command" value={command} maxLength={8000} rows={4}
            onChange={(event) => setCommand(event.target.value)} disabled={sessionLost || commandState === "sending" || commandState === "unknown"} />
          <label htmlFor="foundation-mode">Mode</label>
          <select id="foundation-mode" disabled={sessionLost || commandState === "sending" || commandState === "unknown"} value={mode} onChange={(event) => setMode(event.target.value)}>
            <option value="solve">Solve</option><option value="teach">Teach</option><option value="inspect">Inspect</option>
            <option value="challenge">Challenge</option><option value="build_capability">Build capability</option><option value="explain_change">Explain change</option>
          </select>
          <button type="submit" disabled={!command.trim() || commandState === "sending" || commandState === "unknown" || status === "session" || signingOut || lookingUp}>Submit command</button>
        </form>
        <div aria-live="polite">
          {commandState === "sending" && <p>Submitting; execution is not confirmed.</p>}
          {commandState === "rejected" && <p>Request rejected or keyed acceptance unsupported. No successful acknowledgement was received.</p>}
          {receipt && !sessionLost && <p>Runtime acknowledgement: {receipt.status}. ID: <code>{receipt.id}</code>. This is not independent proof of execution or durability.</p>}
          {commandState === "unknown" && <><p role="alert">Command outcome unknown. Check the durable receipt or retry only the original keyed request.</p>
            <button type="button" disabled={sessionLost || lookingUp || !attempt.current} onClick={() => void send(true)}>Retry original command</button>
            <button type="button" disabled={sessionLost} onClick={() => { setSurface("signals"); setRevision((value) => value + 1); }}>Inspect signal history</button>
            <button type="button" disabled={sessionLost} onClick={() => { attempt.current = null; setCommand(""); setCommandState("idle"); }}>Dismiss uncertainty and start a new command</button></>}
        </div>
        <div>
          <label htmlFor="foundation-recovery-key">Command recovery key</label>
          <input id="foundation-recovery-key" value={recoveryKey} maxLength={36}
            disabled={sessionLost || lookingUp || commandState === "sending" || commandState === "unknown"}
            onChange={event => { setRecoveryKey(event.target.value); setLookupState(""); }} />
          <p>Record this key before leaving the page. Command contents and keys are not saved in browser storage.</p>
          <button type="button" disabled={sessionLost || lookingUp || commandState === "sending" || signingOut || !SIGNAL_KEY_PATTERN.test(recoveryKey.trim())}
            onClick={() => void lookup()}>Check durable receipt</button>
          <p aria-live="polite">{lookupState}</p>
        </div>
      </section>
      <section className={styles.panel} aria-labelledby="observations-heading">
        <h2 id="observations-heading">Runtime observations</h2>
        <nav aria-label="Observation surfaces" className={styles.nav}>
          {SECTIONS.map((item) => <button key={item.id} type="button" aria-pressed={surface === item.id} disabled={sessionLost} onClick={() => setSurface(item.id)}>{item.name}</button>)}
        </nav>
        <div className={styles.row}><h3>{selected?.name}</h3><button type="button" onClick={() => setRevision((value) => value + 1)} disabled={status === "loading" || sessionLost}>Refresh observation</button></div>
        <p role="status">{status === "loading" ? "Loading observation" : status === "current" ? "Observation received" : status === "session" ? "Your session has expired or is not authorized." : read.detail}</p>
        {status === "session" && <Link href="/login" prefetch={false}>Return to sign-in</Link>}
        {current && status !== "session" && <div>
          <p>{unavailable || status === "loading" ? "Previous observation · not current" : "Point-in-time observation · refresh for current data"}: <time dateTime={current.at}>{current.at}</time></p>
          <dl>{current.observation.fields.map((f) => <div key={f.label}><dt>{f.label}</dt><dd>{f.value}</dd></div>)}</dl>
          {current.observation.returned !== null && <p>Showing {current.observation.rows.length} of {current.observation.returned} returned records{current.observation.total !== null ? " · reported total " + current.observation.total : ""}{current.observation.truncated ? " · partial view" : ""}.</p>}
          {current.observation.returned === 0 && <p>No records returned by this observation.</p>}
          <ul className={styles.records}>{current.observation.rows.map((row) => <li key={row.id}><code>{row.id}</code><dl>{row.fields.map((f) => <div key={f.label}><dt>{f.label}</dt><dd>{f.value}</dd></div>)}</dl></li>)}</ul>
        </div>}
      </section>
      <footer className={styles.footer}><Link href="/visualization" prefetch={false}>Open advanced cognitive visualization</Link><p>Optional subsystem. Essential controls do not depend on it.</p></footer>
    </main>
  );
}
