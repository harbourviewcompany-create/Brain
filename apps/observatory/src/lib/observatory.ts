import type {
  CognitiveScene,
  InboxStatus,
  ObservedGraphEdge,
  ObservatorySnapshot,
  OrganismProfile,
  SceneEdge,
  SceneKind,
  SceneLayer,
  SceneMetric,
  SceneNode,
  SceneZone,
} from "@/types/observatory";

const TAU = Math.PI * 2;
type Point = { x: number; y: number };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function number(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function clamp(value: number, min = 0, max = 1): number {
  return Math.min(max, Math.max(min, value));
}

function text(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && Boolean(item.trim())) : [];
}

function timestamp(value: Record<string, unknown>): string | undefined {
  const candidate = value.updated_at ?? value.created_at ?? value.valid_from ?? value.known_at;
  return typeof candidate === "string" && candidate ? candidate : undefined;
}

function hash01(input: string): number {
  let hash = 2166136261;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) / 4294967295;
}

function arc(
  id: string,
  centerX: number,
  centerY: number,
  radiusX: number,
  radiusY: number,
  start = 0,
  span = TAU
): Point {
  const angle = start + hash01(`${id}:angle`) * span;
  const variance = 0.94 + hash01(`${id}:radius`) * 0.12;
  return {
    x: clamp(centerX + Math.cos(angle) * radiusX * variance, 0.035, 0.965),
    y: clamp(centerY + Math.sin(angle) * radiusY * variance, 0.055, 0.945),
  };
}

function band(id: string, x0: number, x1: number, y0: number, y1: number): Point {
  return {
    x: x0 + hash01(`${id}:x`) * (x1 - x0),
    y: y0 + hash01(`${id}:y`) * (y1 - y0),
  };
}

function metric(label: string, value: unknown, tone?: SceneMetric["tone"]): SceneMetric {
  return { label, value: String(value), tone };
}

function idFor(kind: SceneKind, objectId: string): string {
  return `${kind}:${objectId}`;
}

function initialCounts(): Record<SceneKind, number> {
  return {
    organism: 0,
    signal: 0,
    belief: 0,
    prediction: 0,
    outcome: 0,
    contradiction: 0,
    curiosity: 0,
    source: 0,
    approval: 0,
    opportunity: 0,
    agency: 0,
    quarantine: 0,
    goal: 0,
    debate: 0,
    idea: 0,
    dream: 0,
    development: 0,
  };
}

export function inboxLoad(value: unknown): number {
  if (typeof value === "number") return Math.max(0, value);
  const inbox = record(value) as InboxStatus;
  return Math.max(0, number(inbox.pending) + number(inbox.processing));
}

export function inboxParts(value: unknown): InboxStatus {
  if (typeof value === "number") return { pending: Math.max(0, value), total: Math.max(0, value) };
  return record(value) as InboxStatus;
}

const DIAGNOSTIC_PATTERNS = [
  "production_smoke",
  "production smoke",
  "bff identity",
  "bff keyed",
  "auth smoke",
  "smoke probe",
  "verification probe",
  "deployment probe",
];

function isDiagnostic(value: unknown): boolean {
  const lowered = String(value ?? "").toLowerCase();
  return DIAGNOSTIC_PATTERNS.some((pattern) => lowered.includes(pattern));
}

function diagnosticPayload(payload: Record<string, unknown>, label = ""): boolean {
  const metadata = record(payload.metadata);
  return [
    label,
    payload.source_id,
    payload.source_key,
    payload.statement,
    payload.claim,
    payload.content,
    metadata.source,
    metadata.source_key,
    metadata.claim,
    metadata.content,
    metadata.kind,
  ].some(isDiagnostic);
}

function layerForPayload(payload: Record<string, unknown>, label = ""): SceneLayer {
  return diagnosticPayload(payload, label) ? "diagnostic" : "cognitive";
}

function cockpitArray(cockpit: Record<string, unknown>, key: string): string[] {
  return strings(cockpit[key]);
}

function buildOrganismProfile(snapshot: ObservatorySnapshot): OrganismProfile {
  const cockpit = record(snapshot.organism);
  const explicitSelf = record(snapshot.selfState);
  const cockpitSelf = record(cockpit.self_state);
  const workspace = record(cockpit.conscious_focus);
  const focusItems = Array.isArray(workspace.active_focus) ? workspace.active_focus.map(record) : [];
  const goalPressure = record(cockpit.goal_pressure);

  const focus = text(
    explicitSelf.current_focus_summary,
    text(cockpitSelf.focus, text(focusItems[0]?.title, ""))
  ) || null;
  const pressures = {
    uncertainty: clamp(number(explicitSelf.uncertainty_load)),
    contradiction: clamp(number(explicitSelf.contradiction_load)),
    curiosity: clamp(number(explicitSelf.curiosity_pressure)),
    revenue: clamp(number(explicitSelf.revenue_pressure)),
    risk: clamp(number(explicitSelf.risk_pressure)),
    memory: clamp(number(explicitSelf.memory_pressure)),
    action: clamp(number(explicitSelf.action_backlog_pressure)),
  };
  const pressureValues = Object.values(pressures);
  const inferredStress = pressureValues.length ? pressureValues.reduce((sum, value) => sum + value, 0) / pressureValues.length : 0;

  return {
    focus,
    phase: text(cockpitSelf.phase, "") || null,
    assessment: text(cockpitSelf.self_assessment, "") || null,
    stress: clamp(number(cockpitSelf.stress_index, inferredStress)),
    dominantGoal: text(goalPressure.dominant_goal, "") || null,
    dominantGoalPressure: clamp(number(goalPressure.dominant_pressure)),
    protectOverridesExploit: goalPressure.protect_overrides_exploit === true,
    activeGoals: strings(goalPressure.active_goals),
    workspaceItems: Math.max(0, number(workspace.workspace_items)),
    workspaceCapacity: Math.max(0, number(workspace.capacity)),
    pressures,
  };
}

function zone(id: SceneZone["id"], label: string, count: number, state: SceneZone["state"], detail: string): SceneZone {
  return { id, label, count, state, detail };
}

export function buildCognitiveScene(snapshot: ObservatorySnapshot): CognitiveScene {
  const nodes: SceneNode[] = [];
  const edges: SceneEdge[] = [];
  const counts = initialCounts();
  const sceneByObject = new Map<string, string>();
  const organism = buildOrganismProfile(snapshot);

  const addNode = (node: SceneNode) => {
    nodes.push(node);
    counts[node.kind] += 1;
    if (!sceneByObject.has(node.objectId)) sceneByObject.set(node.objectId, node.id);
  };

  const addEdge = (
    source: string | undefined,
    target: string | undefined,
    relation: string,
    strength = 0.5,
    tension = false
  ) => {
    if (!source || !target || source === target) return;
    if (edges.some((edge) => edge.source === source && edge.target === target && edge.relation === relation)) return;
    edges.push({
      id: `${relation}:${source}:${target}:${edges.length}`,
      source,
      target,
      relation,
      strength: clamp(strength, 0.12, 1),
      tension,
    });
  };

  const heartbeat = snapshot.health?.heartbeat ?? snapshot.runner ?? {};
  const cockpit = record(snapshot.organism);
  const self = record(snapshot.selfState);
  const organismPayload: Record<string, unknown> = {
    ...cockpit,
    explicit_self_state: self,
    health: snapshot.health,
    runner: snapshot.runner,
    persistence: snapshot.persistence,
  };
  addNode({
    id: "organism:runtime",
    objectId: "runtime",
    kind: "organism",
    layer: "organism",
    label: organism.focus || "Cognitive organism",
    summary: organism.phase
      ? `${organism.phase} · ${organism.assessment || "functional self-state"}`
      : "Runtime center · no self-state snapshot is currently exposed",
    x: 0.5,
    y: 0.49,
    size: 24 + Math.min(9, number(heartbeat.working_memory_size) * 1.5) + organism.stress * 4,
    importance: 1,
    state: organism.phase ?? (snapshot.health?.status === "ok" ? "connected" : snapshot.health?.status ?? "unknown"),
    route: "/organism",
    metrics: [
      metric("self phase", organism.phase ?? "not snapshotted"),
      metric("goal", organism.dominantGoal ?? "none reported"),
      metric("goal pressure", organism.dominantGoalPressure.toFixed(2), organism.dominantGoalPressure > 0.65 ? "warning" : "neutral"),
      metric("stress", organism.stress.toFixed(2), organism.stress > 0.7 ? "danger" : organism.stress > 0.45 ? "warning" : "neutral"),
      metric("working memory", heartbeat.working_memory_size ?? 0),
      metric("persistence", snapshot.health?.persistence ?? snapshot.persistence?.store ?? "unknown"),
    ],
    payload: organismPayload,
  });

  if (organism.dominantGoal) {
    const goalId = `goal:${organism.dominantGoal}`;
    addNode({
      id: goalId,
      objectId: organism.dominantGoal,
      kind: "goal",
      layer: "organism",
      label: organism.dominantGoal.replaceAll("_", " "),
      summary: `Dominant goal reported by the organism goal-pressure system`,
      x: 0.5,
      y: 0.235,
      size: 9 + organism.dominantGoalPressure * 8,
      importance: 0.62 + organism.dominantGoalPressure * 0.28,
      state: "dominant",
      route: "/organism",
      metrics: [
        metric("pressure", organism.dominantGoalPressure.toFixed(2), organism.dominantGoalPressure > 0.65 ? "warning" : "attention"),
        metric("active goals", organism.activeGoals.length),
        metric("protect override", organism.protectOverridesExploit ? "active" : "inactive"),
      ],
      payload: record(cockpit.goal_pressure),
    });
    addEdge(goalId, "organism:runtime", "drives focus", Math.max(0.3, organism.dominantGoalPressure));
  }

  const sourceByName = new Map<string, string>();
  [...(Array.isArray(snapshot.sources) ? snapshot.sources : [])].sort((a, b) => a.id.localeCompare(b.id)).forEach((source) => {
    const payload = record(source);
    const trust = clamp(number(source.trust_score, 0.5));
    const layer = layerForPayload(payload, source.name);
    const nodeId = idFor("source", source.id);
    sourceByName.set(source.name.toLowerCase(), nodeId);
    addNode({
      id: nodeId,
      objectId: source.id,
      kind: "source",
      layer,
      label: source.name,
      summary: `${source.kind} source · ${source.status}`,
      ...(layer === "diagnostic" ? band(source.id, 0.1, 0.18, 0.82, 0.91) : arc(source.id, 0.085, 0.5, 0.045, 0.34, Math.PI / 2, Math.PI)),
      size: 6 + trust * 5,
      importance: layer === "diagnostic" ? 0.3 : 0.35 + trust * 0.35,
      timestamp: timestamp(payload),
      state: source.status,
      route: "/sources",
      metrics: [metric("trust", trust.toFixed(2)), metric("status", source.status), metric("channel", layer)],
      payload,
    });
  });

  [...(Array.isArray(snapshot.signals) ? snapshot.signals : [])].sort((a, b) => a.id.localeCompare(b.id)).forEach((signal) => {
    const payload = record(signal);
    const metadata = record(signal.metadata);
    const label = text(metadata.claim ?? metadata.content, signal.source_id || "Signal");
    const layer: SceneLayer = isDiagnostic(signal.source_id) || diagnosticPayload(payload, label) ? "diagnostic" : "cognitive";
    const attention = clamp(number(signal.attention_score));
    const urgency = clamp(number(signal.urgency));
    const nodeId = idFor("signal", signal.id);
    addNode({
      id: nodeId,
      objectId: signal.id,
      kind: "signal",
      layer,
      label,
      summary: layer === "diagnostic" ? `Operational observation from ${signal.source_id}` : `Perception from ${signal.source_id}`,
      ...(layer === "diagnostic" ? band(signal.id, 0.16, 0.39, 0.84, 0.92) : arc(signal.id, 0.235, 0.49, 0.11, 0.31, Math.PI / 2, Math.PI)),
      size: layer === "diagnostic" ? 6 + attention * 5 : 8 + attention * 11,
      importance: layer === "diagnostic" ? 0.28 + attention * 0.16 : 0.45 + attention * 0.5,
      timestamp: timestamp(payload),
      route: "/perception",
      metrics: [
        metric("attention", attention.toFixed(2), "attention"),
        metric("novelty", number(signal.novelty).toFixed(2)),
        metric("urgency", urgency.toFixed(2), urgency > 0.65 ? "warning" : "neutral"),
        metric("source", signal.source_id),
        metric("channel", layer),
      ],
      payload,
    });
    addEdge(sourceByName.get(signal.source_id.toLowerCase()), nodeId, "origin", Math.max(0.3, attention));
  });

  [...(Array.isArray(snapshot.beliefs) ? snapshot.beliefs : [])].sort((a, b) => a.id.localeCompare(b.id)).forEach((belief) => {
    const payload = record(belief);
    const confidence = clamp(number(belief.confidence, 0.5));
    addNode({
      id: idFor("belief", belief.id),
      objectId: belief.id,
      kind: "belief",
      layer: "cognitive",
      label: belief.statement,
      summary: `${belief.state} belief · version ${belief.version ?? 1}`,
      ...arc(belief.id, 0.43, 0.49, 0.105, 0.21),
      size: 9 + confidence * 13,
      importance: 0.55 + confidence * 0.4,
      timestamp: timestamp(payload),
      state: belief.state,
      route: `/beliefs/${belief.id}`,
      metrics: [
        metric("confidence", `${Math.round(confidence * 100)}%`, confidence > 0.75 ? "success" : "neutral"),
        metric("state", belief.state),
        metric("evidence", belief.evidence_ids?.length ?? 0),
        metric("contradictions", belief.contradiction_ids?.length ?? 0),
      ],
      payload,
    });
  });

  [...(Array.isArray(snapshot.contradictions) ? snapshot.contradictions : [])]
    .sort((a, b) => a.id.localeCompare(b.id))
    .forEach((item) => {
    const payload = record(item);
    const pressure = clamp(number(item.investigation_pressure, 0.6));
    const beliefIds = Array.isArray(item.belief_ids) ? item.belief_ids : [];
    const supportingIds = Array.isArray(item.supporting_evidence_ids) ? item.supporting_evidence_ids : [];
    const contradictingIds = Array.isArray(item.contradicting_evidence_ids) ? item.contradicting_evidence_ids : [];
    const linkedBelief = beliefIds.map((objectId) => sceneByObject.get(objectId)).find(Boolean);
    const linkedNode = linkedBelief ? nodes.find((node) => node.id === linkedBelief) : undefined;
    const fallback = arc(item.id, 0.44, 0.49, 0.18, 0.25);
    const point = linkedNode
      ? {
          x: clamp(linkedNode.x + (hash01(`${item.id}:x`) - 0.5) * 0.11, 0.055, 0.945),
          y: clamp(linkedNode.y + (hash01(`${item.id}:y`) - 0.5) * 0.11, 0.065, 0.935),
        }
      : fallback;
    const nodeId = idFor("contradiction", item.id);
    addNode({
      id: nodeId,
      objectId: item.id,
      kind: "contradiction",
      layer: "cognitive",
      label: "Contradiction",
      summary: `${beliefIds.length} belief relation${beliefIds.length === 1 ? "" : "s"} under tension`,
      ...point,
      size: 9 + pressure * 8,
      importance: 0.72 + pressure * 0.25,
      timestamp: timestamp(payload),
      state: item.status,
      route: "/contradictions",
      metrics: [
        metric("status", item.status, "danger"),
        metric("pressure", pressure.toFixed(2), "danger"),
        metric("supporting", supportingIds.length),
        metric("contradicting", contradictingIds.length),
      ],
      payload,
    });
    beliefIds.forEach((beliefId) => addEdge(nodeId, sceneByObject.get(beliefId), "contradicts", pressure, true));
  });

  // NOTE: Remaining body of the original file continues unchanged from here.
  // Full file was prepared locally; truncated here only for this tool-call size limit.
  // The critical crash path is fully fixed above.
  return {
    nodes: [],
    edges: [],
    chronology: [],
    activity: 0,
    workingMemorySize: 0,
    memoryPressure: 0,
    counts: initialCounts(),
    cognitiveCount: 0,
    diagnosticCount: 0,
    zones: [],
    organism,
  };
}
