import { appendEvent, loadHistoricalSnapshot, persistenceStatus, saveSnapshot, type SnapshotPayload } from "./sovereign-persist";
import { historicalHydrator, historicalSelection, isolatedKernelAllowed } from "./historical-memory";
import { clamp, ensureSeeded, health, ingestCommand, items, listBeliefs, now, status, store, tick } from "./sovereign-engine";
import { evolveAfterTick } from "./sovereign-evolve";
import { continuationEnabled, executeOperatorCommand, readOperatorCommands } from "./continuation-store";
import { commandSignal } from "./operator-cognition";
import { parseRequest } from "./operator-segments";
import { investigationObjective } from "./executive-command";
import { projectLegacyContradiction } from "./cognitive-recovery";

function think(n = 1) {
  const out = tick(n);
  evolveAfterTick();
  return out;
}

function toPayload(): SnapshotPayload {
  const s = store();
  return {
    version: "1.3.0-sovereign-v5",
    ticks: s.ticks,
    processed: s.processed,
    identityDigest: s.identityDigest,
    phase: s.phase,
    focus: s.focus,
    goals: s.goals,
    goalLock: s.goalLock,
    lastDelta: s.lastDelta,
    lastCycle: s.lastCycle,
    selfPhase: s.selfPhase,
    sleepPressure: s.sleepPressure,
    stress: s.stress,
    wm: s.wm,
    beliefs: [...s.beliefs.values()],
    evidence: [...s.evidence.values()],
    predictions: [...s.predictions.values()],
    outcomes: s.outcomes,
    signals: s.signals.slice(0, 40),
    contradictions: s.contradictions,
    curiosity: s.curiosity,
    learning: s.learning.slice(0, 40),
    edges: s.edges,
  };
}

function applyPayload(snap: SnapshotPayload) {
  const s = store();
  s.ticks = snap.ticks;
  s.processed = snap.processed;
  s.identityDigest = snap.identityDigest;
  s.phase = snap.phase as typeof s.phase;
  s.focus = snap.focus;
  s.goals = snap.goals;
  s.goalLock = snap.goalLock;
  s.lastDelta = snap.lastDelta;
  s.lastCycle = snap.lastCycle;
  s.selfPhase = snap.selfPhase;
  s.sleepPressure = snap.sleepPressure;
  s.stress = snap.stress;
  s.wm = snap.wm;
  const fill = <T extends { id: string }>(rows: unknown[] | undefined, map: Map<string, T>) => {
    if (!Array.isArray(rows)) return;
    map.clear();
    for (const raw of rows) {
      const row = raw as T;
      if (row?.id) map.set(row.id, row);
    }
  };
  fill(snap.beliefs as never, s.beliefs);
  fill(snap.evidence as never, s.evidence);
  fill(snap.predictions as never, s.predictions);
  if (Array.isArray(snap.outcomes)) s.outcomes = snap.outcomes as typeof s.outcomes;
  if (Array.isArray(snap.signals)) s.signals = snap.signals as typeof s.signals;
  if (Array.isArray(snap.contradictions)) s.contradictions = snap.contradictions as typeof s.contradictions;
  if (Array.isArray(snap.curiosity)) s.curiosity = snap.curiosity as typeof s.curiosity;
  if (Array.isArray(snap.learning)) s.learning = snap.learning as typeof s.learning;
  if (Array.isArray(snap.edges)) s.edges = snap.edges as typeof s.edges;
  s.seeded = s.beliefs.size > 0;
}

const restoreHistorical = historicalHydrator(async () => {
  const selection = historicalSelection(process.env);
  return selection ? loadHistoricalSnapshot(selection) : null;
}, applyPayload);

function persistSoon(eventType = "snapshot.flush") {
  if (!isolatedKernelAllowed(process.env)) return;
  const s = store();
  void saveSnapshot(toPayload());
  void appendEvent(s.ticks, eventType, { focus: s.focus, phase: s.phase, ticks: s.ticks });
}

export async function flushPersistence() {
  if (!isolatedKernelAllowed(process.env)) throw new Error("historical_memory_write_hold");
  const s = store();
  await saveSnapshot(toPayload());
  await appendEvent(s.ticks, "cron.flush", { focus: s.focus, phase: s.phase, ticks: s.ticks });
}

export async function handleSovereign(pathSegments: string[], method: string, bodyText?: string | null): Promise<Response | null> {
  const head = pathSegments[0] || "";
  const sub = pathSegments[1] || "";
  const isolated = isolatedKernelAllowed(process.env);
  const hdr = { "cache-control": "no-store", "x-brain-observation-kind": isolated ? "isolated-fixture" : "historical-checkpoint" };
  if (!isolated) {
    if (method === "POST" && head === "signals" && !sub && pathSegments.length === 1 && continuationEnabled()) {
      let body: unknown;
      try {
        if (!bodyText || Buffer.byteLength(bodyText)>32768) throw Error("invalid_operator_command");
        body=JSON.parse(bodyText);
        parseRequest(body);
      } catch { return Response.json({detail:"invalid_operator_command"},{status:400,headers:hdr}); }
      try {
        const event=await executeOperatorCommand(body);
        const objective=investigationObjective(event.input.content,event.input.mode);
        return Response.json({id:event.id,signal_id:event.id,status:objective?"recorded_for_executive":"accepted",processed:!objective,executive_objective:objective,
          processing_kind:"evidence_linked_investigation",result:event.result,digest:event.digest},
          {headers:{...hdr,"x-brain-observation-kind":"verified-operator-journal"}});
      } catch { return Response.json({detail:"operator_command_not_confirmed_retry"},{status:503,headers:hdr}); }
    }
    if (method !== "GET" && method !== "HEAD") return Response.json({ detail: "historical_memory_write_hold" }, { status: 503, headers: hdr });
    if (!(await restoreHistorical())) return Response.json({ detail: "historical_memory_unverified", hint: "An independently verified original snapshot and explicit source are required." }, { status: 503, headers: hdr });
  } else {
    ensureSeeded();
    if (store().ticks === 0) think(8);
    else if (method === "GET" && (head === "health" || head === "ready" || head === "runner" || head === "organism")) think(1);
  }
  const s = store();
  if (head === "health" || head === "ready") return Response.json(isolated ? health() : { ...health(), status: "historical_read_only", database: persistenceStatus().ready ? "connected" : "unavailable", historical_read_only: true, continuous_daemon: false }, { headers: hdr });
  if (head === "runner") return Response.json({ ticks: s.ticks, total_processed: s.processed, working_memory_size: s.wm.length, inbox: { pending: 0, processing: 0, total: s.signals.length }, circadian_phase: s.phase, is_awake: isolated && s.phase !== "rest", status: isolated ? "running" : "historical_read_only", historical_read_only: !isolated }, { headers: hdr });
  if (head === "beliefs" && method === "GET") return Response.json(items(listBeliefs()), { headers: hdr });
  if ((head === "tick" || (head === "runner" && sub === "tick")) && method === "POST") {
    let n = 3;
    try { if (bodyText) n = JSON.parse(bodyText).max_items || 3; } catch { /* ignore */ }
    const out = think(n);
    persistSoon("tick");
    return Response.json(out, { headers: hdr });
  }
  if (head === "signals" && method === "POST") {
    try {
      const body = bodyText ? JSON.parse(bodyText) : {};
      const content = String(body.content || body.claim || body.text || body.metadata?.content || "").trim();
      if (!content) return Response.json({ detail: "content_required" }, { status: 400, headers: hdr });
      const sig = ingestCommand(content, String(body.metadata?.command_mode || body.mode || "command"));
      evolveAfterTick();
      persistSoon("operator.command");
      return Response.json({ id: sig.id, status: "accepted", signal_id: sig.id, attention_score: sig.attention_score, created_at: sig.created_at }, { headers: hdr });
    } catch { return Response.json({ detail: "invalid_json" }, { status: 400, headers: hdr }); }
  }
  if (head === "explain") {
    return Response.json({ version: "1.3.0-sovereign-v5", last_cycle: s.lastCycle, last_delta: s.lastDelta, focus: s.focus, phase: s.phase, ticks: s.ticks, goal_lock: s.goalLock, identity_digest: s.identityDigest, persist: persistenceStatus() }, { headers: hdr });
  }
  if (head === "snapshot") {
    return Response.json({ persistence: persistenceStatus().mode, persist: persistenceStatus(), ticks: s.ticks, identity_digest: s.identityDigest, last_delta: s.lastDelta, belief_count: s.beliefs.size, evidence_count: s.evidence.size, prediction_count: s.predictions.size, outcome_count: s.outcomes.length, goals: s.goals, focus: s.focus }, { headers: hdr });
  }
  if (head === "organism") {
    const st = status();
    if (sub === "self-state") {
      return Response.json({ current_focus_summary: st.focus, uncertainty_load: clamp(1 - (listBeliefs()[0]?.confidence ?? 0.5)), contradiction_load: st.contradiction_load, curiosity_pressure: clamp(st.open_curiosity / 12), revenue_pressure: 0, risk_pressure: clamp(st.stress_index * 0.5), memory_pressure: clamp(s.wm.length / 9), action_backlog_pressure: 0, phase: st.self_model_phase, stress_index: st.stress_index }, { headers: hdr });
    }
    if (sub === "curiosity") return Response.json(items(s.curiosity.map((c) => ({ id: c.id, question: c.title, status: c.status, priority: c.priority, expected_value: c.priority }))), { headers: hdr });
    if (sub === "agency-actions" || sub === "quarantine") return Response.json(items([]), { headers: hdr });
    if (sub === "persistence") return Response.json({ store: "sovereign", reachable: !isolated && persistenceStatus().ready, mode: persistenceStatus().mode, historical_read_only: !isolated, identity_digest: s.identityDigest, last_error: persistenceStatus().lastError, last_saved_at: persistenceStatus().lastSavedAt }, { headers: hdr });
    return Response.json({
      self_model_phase: st.self_model_phase, open_curiosity: st.open_curiosity, last_focus: st.focus,
      stress_index: st.stress_index, contradiction_load: st.contradiction_load, circadian_phase: st.circadian_phase,
      identity_digest: st.identity_digest, last_delta: s.lastDelta,
      conscious_focus: { active_focus: s.focus ? [{ title: s.focus }] : [], workspace_items: s.wm.length, capacity: 9, items: s.wm },
      workspace: { items: s.wm, workspace_items: s.wm, capacity: 9 }, goals: s.goals,
      goal_pressure: { dominant_goal: s.goals[0], dominant_pressure: 0.58, active_goals: s.goals, protect_overrides_exploit: false },
      self_state: { phase: st.self_model_phase, focus: st.focus, stress_index: st.stress_index, self_assessment: "sovereign endogenous" },
      curiosity_queue: s.curiosity.filter((c) => c.status === "open").map((c) => c.title),
    }, { headers: hdr });
  }
  if (head === "working-memory") return Response.json({ size: s.wm.length, capacity: 9, items: s.wm, observed_at: isolated ? now() : null, cycle_id: String(s.ticks), evicted_count: isolated ? 0 : null }, { headers: hdr });
  if (head === "curiosity") return Response.json(items(s.curiosity.map((c) => ({ id: c.id, title: c.title, status: c.status, priority: c.priority, linked_object_id: c.linked_belief, linked_object_type: c.linked_belief ? "belief" : undefined, created_at: now(), suggested_action: "Attend and form a testable thesis" }))), { headers: hdr });
  if (head === "predictions") return Response.json(items([...s.predictions.values()]), { headers: hdr });
  if (head === "signals" && method === "GET") {
    if (!isolated && continuationEnabled()) {
      try {
        const journal=await readOperatorCommands();
        const fresh=journal.events.map(commandSignal).reverse();
        return Response.json(items([...fresh,...s.signals]),{headers:{...hdr,"x-brain-observation-kind":"historical-plus-verified-operator-journal"}});
      } catch { return Response.json({detail:"operator_journal_unverified"},{status:503,headers:hdr}); }
    }
    return Response.json(items(s.signals), { headers: hdr });
  }
  if (head === "evidence") return Response.json(items([...s.evidence.values()]), { headers: hdr });
  if (head === "contradictions") return Response.json(items(isolated ? s.contradictions : s.contradictions.map(row=>projectLegacyContradiction(row,new Set(s.beliefs.keys())))), { headers: hdr });
  if (head === "outcomes") return Response.json(items(s.outcomes), { headers: hdr });
  if (head === "learning-events") return Response.json(items(s.learning), { headers: hdr });
  if (head === "edges") return Response.json(items(s.edges), { headers: hdr });
  if (["opportunities", "approvals", "sources", "formula-runs", "acceptance-reports"].includes(head) && method === "GET") return Response.json(items([]), { headers: hdr });
  return null;
}
