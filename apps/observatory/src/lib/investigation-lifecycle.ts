/** V2 investigation contract. V1 planning and digests remain unchanged.
 * This is a pure candidate: no acquisition, storage, authentication or factual
 * promotion occurs here. Only a trusted, replay-stable receipt verifier may
 * authorize a review or reopen; production binding is a separate release gate.
 *
 * Capacity: MAX_EVENTS bounds an in-memory candidate journal. Segmented
 * durable storage (segmented-investigations) is the intended handoff before
 * any production promotion; do not raise MAX_EVENTS as a substitute.
 *
 * Transition table (status x action -> next):
 *   queued            + open          -> awaiting_evidence  (receiptDigest must be null)
 *   awaiting_evidence + record_review -> review_recorded    (receipt required + verified)
 *   review_recorded   + reopen        -> awaiting_evidence  (new round; receipt required)
 * All other combinations throw investigation_transition_invalid.
 */
import { historicalDigest } from "./historical-memory";
import { verifyJournal } from "./cognitive-continuation";
import type { SnapshotPayload } from "./sovereign-persist";

export type InvestigationKind = "evidence_review" | "prediction_review";
export type InvestigationStatus = "queued" | "awaiting_evidence" | "review_recorded";
export type InvestigationTask = {
  id: string;
  kind: InvestigationKind;
  beliefId: string;
  predictionId: string | null;
  round: number;
  investigationId: string;
  status: InvestigationStatus;
  legacyDigest: string | null;
  reviewDigest: string | null;
};
export type InvestigationAction = {
  taskId: string;
  kind: "open" | "record_review" | "reopen";
  at: string;
  requestDigest: string;
  receiptDigest: string | null;
};
type Event = InvestigationAction & {
  sequence: number;
  previousDigest: string;
  investigationId: string;
  digest: string;
};
export type InvestigationJournal = {
  format: "brain-investigations-v2";
  rootDigest: string;
  legacyHead: string;
  events: Event[];
};
/** Receipt verifier must return strictly true to authorize. Prefer integrating
 * through assessAuthorityReceipt / validateBundle so rejection reasons are not
 * collapsed; boolean false is treated as investigation_receipt_unverified_or_reused.
 */
export type ReceiptVerifier = (
  action: Readonly<InvestigationAction>,
  task: Readonly<InvestigationTask>,
) => boolean;

/** Documented legal transitions for review and static analysis. */
export const INVESTIGATION_TRANSITIONS = Object.freeze({
  queued: Object.freeze({ open: "awaiting_evidence" as const }),
  awaiting_evidence: Object.freeze({ record_review: "review_recorded" as const }),
  review_recorded: Object.freeze({ reopen: "awaiting_evidence" as const }),
});

const hex = /^[a-f0-9]{64}$/;
const iso = (v: string) =>
  typeof v === "string" && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const record = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
/** Bounded candidate; segmented persistence remains a separate release gate. */
export const INVESTIGATION_MAX_EVENTS = 4096;

function roundId(taskId: string, round: number) {
  return historicalDigest({ format: "brain-investigation-round-v2", taskId, round });
}

function initial(root: SnapshotPayload, rootDigest: string, legacy: unknown) {
  const verified = verifyJournal(legacy, root, rootDigest);
  const legacyHead = verified.cycles.at(-1)?.digest ?? rootDigest;
  const tasks = new Map<string, InvestigationTask>();
  const beliefs = new Set(
    root.beliefs
      .filter(record)
      .map((b) => b.id)
      .filter((id): id is string => typeof id === "string"),
  );
  function add(kind: InvestigationKind, beliefId: string, predictionId: string | null) {
    const id = historicalDigest({
      format: "brain-investigation-task-v2",
      rootDigest,
      kind,
      beliefId,
      predictionId,
    });
    const previous = verified.cycles.find(
      (c) =>
        c.plan.kind === kind &&
        c.plan.beliefId === beliefId &&
        c.plan.predictionId === predictionId,
    );
    tasks.set(id, {
      id,
      kind,
      beliefId,
      predictionId,
      round: 1,
      investigationId: roundId(id, 1),
      status: previous ? "awaiting_evidence" : "queued",
      legacyDigest: previous?.digest ?? null,
      reviewDigest: null,
    });
  }
  for (const beliefId of [...beliefs].sort()) add("evidence_review", beliefId, null);
  let orphanPredictions = 0;
  for (const p of root.predictions.filter(record)) {
    if (p.status !== "open") continue;
    if (
      typeof p.id !== "string" ||
      typeof p.belief_id !== "string" ||
      !beliefs.has(p.belief_id)
    ) {
      orphanPredictions++;
      continue;
    }
    add("prediction_review", p.belief_id, p.id);
  }
  return {
    tasks,
    orphanPredictions,
    legacyHead,
    legacyAt: verified.cycles.at(-1)?.completedAt ?? null,
  };
}

export function emptyInvestigationJournal(
  root: SnapshotPayload,
  rootDigest: string,
  legacy: unknown,
): InvestigationJournal {
  const { legacyHead } = initial(root, rootDigest, legacy);
  return { format: "brain-investigations-v2", rootDigest, legacyHead, events: [] };
}

function transition(
  tasks: Map<string, InvestigationTask>,
  journal: InvestigationJournal,
  action: InvestigationAction,
  verifyReceipt: ReceiptVerifier,
  legacyAt: string | null,
): Event {
  if (
    !record(action) ||
    Object.keys(action).sort().join("|") !== "at|kind|receiptDigest|requestDigest|taskId" ||
    !iso(action.at) ||
    typeof action.taskId !== "string" ||
    !hex.test(action.taskId) ||
    typeof action.requestDigest !== "string" ||
    !hex.test(action.requestDigest) ||
    !["open", "record_review", "reopen"].includes(action.kind) ||
    (action.receiptDigest !== null &&
      (typeof action.receiptDigest !== "string" || !hex.test(action.receiptDigest)))
  )
    throw Error("invalid_investigation_action");
  if (journal.events.length >= INVESTIGATION_MAX_EVENTS)
    throw Error("investigation_capacity_reached");
  const prior = journal.events.at(-1);
  if ((prior?.at ?? legacyAt ?? "") > action.at) throw Error("investigation_clock_rollback");
  if (journal.events.some((e) => e.requestDigest === action.requestDigest))
    throw Error("investigation_request_reused");
  const task = tasks.get(action.taskId);
  if (!task) throw Error("investigation_task_unknown");
  let next: InvestigationTask;
  if (action.kind === "open") {
    if (task.status !== "queued" || action.receiptDigest !== null)
      throw Error("investigation_transition_invalid");
    next = { ...task, status: "awaiting_evidence" };
  } else {
    if (
      (action.kind === "record_review" && task.status !== "awaiting_evidence") ||
      (action.kind === "reopen" && task.status !== "review_recorded")
    )
      throw Error("investigation_transition_invalid");
    if (
      !action.receiptDigest ||
      journal.events.some((e) => e.receiptDigest === action.receiptDigest) ||
      verifyReceipt(Object.freeze({ ...action }), Object.freeze({ ...task })) !== true
    )
      throw Error("investigation_receipt_unverified_or_reused");
    next =
      action.kind === "record_review"
        ? { ...task, status: "review_recorded", reviewDigest: action.receiptDigest }
        : {
            ...task,
            round: task.round + 1,
            investigationId: roundId(task.id, task.round + 1),
            status: "awaiting_evidence",
            reviewDigest: null,
          };
  }
  const body = {
    ...action,
    sequence: journal.events.length + 1,
    previousDigest: prior?.digest ?? journal.legacyHead,
    investigationId: next.investigationId,
  };
  const event = { ...body, digest: historicalDigest(body) };
  tasks.set(task.id, next);
  return event;
}

export function replayInvestigationJournal(
  value: unknown,
  root: SnapshotPayload,
  rootDigest: string,
  legacy: unknown,
  verifyReceipt: ReceiptVerifier,
) {
  const { tasks, orphanPredictions, legacyHead, legacyAt } = initial(root, rootDigest, legacy);
  const journal: InvestigationJournal = {
    format: "brain-investigations-v2",
    rootDigest,
    legacyHead,
    events: [],
  };
  if (
    !record(value) ||
    value.format !== journal.format ||
    value.rootDigest !== rootDigest ||
    value.legacyHead !== legacyHead ||
    !Array.isArray(value.events) ||
    value.events.length > INVESTIGATION_MAX_EVENTS
  )
    throw Error("invalid_investigation_journal");
  for (const stored of value.events) {
    if (!record(stored)) throw Error("invalid_investigation_event");
    const action = {
      taskId: stored.taskId,
      kind: stored.kind,
      at: stored.at,
      requestDigest: stored.requestDigest,
      receiptDigest: stored.receiptDigest,
    } as InvestigationAction;
    const event = transition(tasks, journal, action, verifyReceipt, legacyAt);
    if (historicalDigest(event) !== historicalDigest(stored))
      throw Error("investigation_event_mismatch");
    journal.events.push(event);
  }
  if (historicalDigest(journal) !== historicalDigest(value))
    throw Error("investigation_envelope_mismatch");
  return {
    journal,
    tasks: [...tasks.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    orphanPredictions,
  };
}

export function appendInvestigationAction(
  value: unknown,
  root: SnapshotPayload,
  rootDigest: string,
  legacy: unknown,
  action: InvestigationAction,
  verifyReceipt: ReceiptVerifier,
) {
  const verified = replayInvestigationJournal(value, root, rootDigest, legacy, verifyReceipt);
  const tasks = new Map(verified.tasks.map((t) => [t.id, t]));
  const legacyAt = verifyJournal(legacy, root, rootDigest).cycles.at(-1)?.completedAt ?? null;
  const event = transition(tasks, verified.journal, action, verifyReceipt, legacyAt);
  return { ...verified.journal, events: [...verified.journal.events, event] };
}
