/**
 * Brain Runtime API client (browser-safe).
 *
 * All calls go to same-origin /api/brain/* which proxies to Railway and
 * attaches upstream credentials on the server. The browser never sees them.
 */

import type {
  Belief,
  HealthResponse,
  ListResponse,
  Prediction,
  ApprovalRequest,
  Contradiction,
  CuriosityTask,
  FormulaRun,
  Opportunity,
  Signal,
  Outcome,
  AcceptanceReport,
  Source,
  OrganismCockpit,
  OrganismSelfState,
  OrganismCuriosityTask,
  OrganismAgencyAction,
  OrganismQuarantineItem,
  OrganismPersistenceStatus,
} from "@/types/brain";
import type {
  BrainCommandMode,
  BrainCommandReceipt,
  LearningEvent,
  ObservedEvidence,
  WorkingMemoryObservation,
} from "@/types/living-brain";

const BFF = "/api/brain";

export function isApiConfigured(): boolean {
  return true;
}

export function apiBase(): string {
  return BFF;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(init?.headers as Record<string, string> | undefined),
  };
  const res = await fetch(`${BFF}${path}`, {
    ...init,
    headers,
    cache: "no-store",
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Brain API ${res.status}: ${body || res.statusText}`);
  }
  return res.json() as Promise<T>;
}

/** Soft request: null on 404 only. Auth errors still throw so cockpit shows them. */
async function requestOptional<T>(path: string, signal?: AbortSignal): Promise<T | null> {
  const res = await fetch(`${BFF}${path}`, {
    headers: { "content-type": "application/json" },
    cache: "no-store",
    signal,
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Brain API ${res.status}: ${body || res.statusText}`);
  }
  return res.json() as Promise<T>;
}

function optionalItems<T>(data: { items: T[] } | null, path: string, signal?: AbortSignal): T[] {
  // The Observatory supplies a signal and must distinguish unavailable from empty.
  if (data === null && !signal) return [];
  if (!data || !Array.isArray(data.items)) throw new Error(`${path}: items unavailable or malformed`);
  return data.items;
}

export async function getHealth(signal?: AbortSignal): Promise<HealthResponse> {
  return request<HealthResponse>("/health", { signal });
}

export async function createBelief(statement: string, confidence = 0.5) {
  return request<{ id: string; statement: string; confidence: number; state: string }>(
    "/beliefs",
    { method: "POST", body: JSON.stringify({ statement, confidence }) },
  );
}

export async function learn(
  beliefId: string,
  claim: string,
  sourceId: string,
  reliability: number,
  supports: boolean,
) {
  return request<{
    id: string;
    statement: string;
    confidence: number;
    state: string;
    version: number;
  }>("/learn", {
    method: "POST",
    body: JSON.stringify({
      belief_id: beliefId,
      claim,
      source_id: sourceId,
      reliability,
      supports,
    }),
  });
}

export async function submitBrainCommand(
  content: string,
  mode: BrainCommandMode,
  requestId: string,
): Promise<BrainCommandReceipt> {
  const command = content.trim();
  if (!command) throw new Error("command_required");

  // The canonical write boundary is POST /signals. We mark operator commands
  // explicitly in metadata so durable command history can be reconstructed
  // from the same event stream without introducing a parallel chat database.
  return request<BrainCommandReceipt>("/signals", {
    method: "POST",
    body: JSON.stringify({
      content: command,
      claim: command,
      source_key: "operator",
      request_id: requestId,
      metadata: {
        operator_command: true,
        command_mode: mode,
        ui_surface: "living_brain",
      },
      process_now: false,
    }),
  });
}

export async function getPrediction(id: string) {
  return request<Prediction>(`/predictions/${id}`);
}

export async function createPrediction(body: {
  statement: string;
  expected_value: number;
  confidence?: number;
  horizon_seconds?: number;
  belief_id?: string;
  action_id?: string;
}) {
  return request<Prediction>("/predictions", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function listBeliefs(signal?: AbortSignal): Promise<ListResponse<Belief> & { source?: string }> {
  return request<ListResponse<Belief> & { source?: string }>("/beliefs", { signal });
}

export async function getBelief(id: string): Promise<Belief> {
  return request<Belief>(`/beliefs/${id}`);
}

export async function listPredictions(signal?: AbortSignal): Promise<ListResponse<Prediction>> {
  return request<ListResponse<Prediction>>("/predictions", { signal });
}

export async function listSignals(signal?: AbortSignal): Promise<ListResponse<Signal>> {
  return request<ListResponse<Signal>>("/signals", { signal });
}

export async function listEvidence(signal?: AbortSignal): Promise<ListResponse<ObservedEvidence>> {
  return request<ListResponse<ObservedEvidence>>("/evidence", { signal });
}

export async function listLearningEvents(signal?: AbortSignal): Promise<ListResponse<LearningEvent>> {
  return request<ListResponse<LearningEvent>>("/learning-events", { signal });
}

export async function getWorkingMemoryObservation(signal?: AbortSignal): Promise<WorkingMemoryObservation> {
  return request<WorkingMemoryObservation>("/working-memory", { signal });
}

export async function listOpportunities(signal?: AbortSignal): Promise<ListResponse<Opportunity>> {
  return request<ListResponse<Opportunity>>("/opportunities", { signal });
}

export async function listApprovals(signal?: AbortSignal): Promise<ListResponse<ApprovalRequest>> {
  return request<ListResponse<ApprovalRequest>>("/approvals", { signal });
}

export async function listContradictions(signal?: AbortSignal): Promise<ListResponse<Contradiction>> {
  return request<ListResponse<Contradiction>>("/contradictions", { signal });
}

export async function listCuriosityTasks(signal?: AbortSignal): Promise<ListResponse<CuriosityTask>> {
  return request<ListResponse<CuriosityTask>>("/curiosity", { signal });
}

export async function listSources(signal?: AbortSignal): Promise<ListResponse<Source>> {
  return request<ListResponse<Source>>("/sources", { signal });
}

export async function listOutcomes(signal?: AbortSignal): Promise<ListResponse<Outcome>> {
  return request<ListResponse<Outcome>>("/outcomes", { signal });
}

export async function listFormulaRuns(): Promise<ListResponse<FormulaRun>> {
  return request<ListResponse<FormulaRun>>("/formula-runs");
}

export async function listAcceptanceReports(): Promise<ListResponse<AcceptanceReport>> {
  return request<ListResponse<AcceptanceReport>>("/acceptance-reports");
}

export async function getOrganismCockpit(signal?: AbortSignal): Promise<OrganismCockpit | null> {
  return requestOptional<OrganismCockpit>("/organism/cockpit", signal);
}

export async function getOrganismSelfState(signal?: AbortSignal): Promise<OrganismSelfState | null> {
  return requestOptional<OrganismSelfState>("/organism/self-state", signal);
}

export async function listOrganismCuriosity(signal?: AbortSignal): Promise<OrganismCuriosityTask[]> {
  const data = await requestOptional<{ items: OrganismCuriosityTask[] }>("/organism/curiosity", signal);
  return optionalItems(data, "/organism/curiosity", signal);
}

export async function listOrganismAgencyActions(signal?: AbortSignal): Promise<OrganismAgencyAction[]> {
  const data = await requestOptional<{ items: OrganismAgencyAction[] }>("/organism/agency-actions", signal);
  return optionalItems(data, "/organism/agency-actions", signal);
}

export async function approveOrganismAgencyAction(actionId: string, approvedBy: string) {
  return request<Record<string, unknown>>("/organism/agency/approve", {
    method: "POST",
    body: JSON.stringify({ action_id: actionId, approved_by: approvedBy }),
  });
}

export async function listOrganismQuarantine(signal?: AbortSignal): Promise<OrganismQuarantineItem[]> {
  const data = await requestOptional<{ items: OrganismQuarantineItem[] }>("/organism/quarantine", signal);
  return optionalItems(data, "/organism/quarantine", signal);
}

export async function getOrganismPersistenceStatus(signal?: AbortSignal): Promise<OrganismPersistenceStatus | null> {
  return requestOptional<OrganismPersistenceStatus>("/organism/persistence/status", signal);
}

export async function getBffStatus(): Promise<{
  brain_api_key_configured: boolean;
  fix: string | null;
  sample_authed_beliefs: { status: number; detail?: string } | null;
}> {
  const res = await fetch("/api/brain-status", { cache: "no-store" });
  if (!res.ok) throw new Error(`status ${res.status}`);
  return res.json();
}
