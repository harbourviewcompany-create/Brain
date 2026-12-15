"use client";

import { useEffect, useRef, useState } from "react";
import {
  getHealth,
  getOrganismCockpit,
  getOrganismPersistenceStatus,
  getOrganismSelfState,
  getWorkingMemoryObservation,
  listApprovals,
  listBeliefs,
  listContradictions,
  listCuriosityTasks,
  listEvidence,
  listLearningEvents,
  listOpportunities,
  listOrganismAgencyActions,
  listOrganismCuriosity,
  listOrganismQuarantine,
  listOutcomes,
  listPredictions,
  listSignals,
  listSources,
} from "@/lib/api";
import type { Contradiction, ListResponse, Opportunity } from "@/types/brain";
import type { ObservedGraphEdge, ObservatorySnapshot, RunnerStatus } from "@/types/observatory";
import {
  formatIntegrityErrors,
  canonicalObservation,
  hasIntegrityFailure,
  observationFreshness,
  readListEnvelope,
  reconcileRelationshipRecords,
  runPollWithDeadline,
  normalizeIdArray,
  normalizeContradictionList,
  normalizeOpportunityList,
  type IntegrityIssue,
} from "@/lib/integrity";

const LIVE_POLL_MS = 5_000;
const HIDDEN_POLL_MS = 20_000;
const MAX_SNAPSHOTS = 120;
const POLL_DEADLINE_MS = 15_000;

async function fetchBff<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api/brain${path}`, { cache: "no-store", signal });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`${path} ${response.status}: ${body || response.statusText}`);
  }
  return response.json() as Promise<T>;
}

function valueOr<T>(result: PromiseSettledResult<T>, fallback: T, label: string, errors: string[]): T {
  if (result.status === "fulfilled") {
    if (result.value === null || result.value === undefined || typeof result.value !== "object" ||
        Array.isArray(result.value) !== Array.isArray(fallback) ||
        (Array.isArray(result.value) && result.value.some((item) => !item || typeof item !== "object" || Array.isArray(item)))) {
      errors.push(`integrity:${label}: unavailable or malformed response`);
      return fallback;
    }
    return result.value;
  }
  const reason = result.reason;
  errors.push(`${label}: ${reason instanceof Error ? reason.message : String(reason)}`);
  return fallback;
}

function listOr<T>(result: PromiseSettledResult<ListResponse<T>>, fallback: T[], label: string, errors: string[]): T[] {
  if (result.status === "rejected") {
    valueOr(result, { items: fallback }, label, errors);
    return fallback;
  }
  const envelope = readListEnvelope(result.value, label);
  if (hasIntegrityFailure(envelope.issues)) {
    errors.push(...formatIntegrityErrors(envelope.issues));
    return fallback;
  }
  if (envelope.value.some((item) => !item || typeof item !== "object" || Array.isArray(item) ||
      (label !== "edges" && (typeof (item as { id?: unknown }).id !== "string" || !(item as { id: string }).id.trim())))) {
    errors.push(`integrity:${label}: malformed record`);
    return fallback;
  }
  return result.value.items;
}

function relationshipEnvelope<T>(result: PromiseSettledResult<ListResponse<T>>, label: string, errors: string[], issues: IntegrityIssue[]): unknown[] | null {
  if (result.status === "rejected") {
    valueOr(result, { items: [] }, label, errors);
    return null;
  }
  const envelope = readListEnvelope(result.value, label);
  issues.push(...envelope.issues);
  return hasIntegrityFailure(envelope.issues) ? null : envelope.value;
}

function signatureOf(snapshot: Omit<ObservatorySnapshot, "signature">): string {
  // Exclude the poll clock so unchanged observations do not fill history.
  const semantic = { ...snapshot, capturedAt: null, verifiedAt: null };
  return canonicalObservation(semantic);
}

export function useBrainObservatory() {
  const [snapshot, setSnapshot] = useState<ObservatorySnapshot | null>(null);
  const [history, setHistory] = useState<ObservatorySnapshot[]>([]);
  const [loading, setLoading] = useState(true);
  const [pollError, setPollError] = useState<string | null>(null);
  const currentRef = useRef<ObservatorySnapshot | null>(null);
  const inFlightRef = useRef(false);
  const generationRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    let cancelled = false;
    let timeout: ReturnType<typeof setTimeout> | null = null;

    const clearTimer = () => {
      if (timeout) {
        clearTimeout(timeout);
        timeout = null;
      }
    };

    const schedule = () => {
      clearTimer();
      if (cancelled) return;
      timeout = setTimeout(() => {
        void poll();
      }, document.hidden ? HIDDEN_POLL_MS : LIVE_POLL_MS);
    };

    const poll = async () => {
      if (cancelled || inFlightRef.current) {
        schedule();
        return;
      }
      inFlightRef.current = true;
      const generation = ++generationRef.current;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const previous = currentRef.current;
      const errors: string[] = [];
      const integrityIssues: IntegrityIssue[] = [];

      try {
        const signal = controller.signal;
        const pending = Promise.allSettled([
          getHealth(signal),
          fetchBff<RunnerStatus>("/runner/status", signal),
          listSignals(signal),
          listEvidence(signal),
          getWorkingMemoryObservation(signal),
          listBeliefs(signal),
          listPredictions(signal),
          fetchBff<ListResponse<ObservedGraphEdge>>("/edges", signal),
          listContradictions(signal),
          listCuriosityTasks(signal),
          listSources(signal),
          listApprovals(signal),
          listOpportunities(signal),
          listOutcomes(signal),
          listLearningEvents(signal),
          getOrganismCockpit(signal),
          getOrganismSelfState(signal),
          listOrganismCuriosity(signal),
          listOrganismAgencyActions(signal),
          listOrganismQuarantine(signal),
          getOrganismPersistenceStatus(signal),
        ] as const);
        const reads = await runPollWithDeadline(pending, controller, POLL_DEADLINE_MS);

        if (cancelled || generation !== generationRef.current) return;

        const rawContradictions = relationshipEnvelope(reads[8], "contradictions", errors, integrityIssues);
        const rawOpportunities = relationshipEnvelope(reads[12], "opportunities", errors, integrityIssues);
        const contradictionsNorm = rawContradictions === null ? null : normalizeContradictionList<Contradiction>(rawContradictions);
        const opportunitiesNorm = rawOpportunities === null ? null : normalizeOpportunityList<Opportunity>(rawOpportunities);
        integrityIssues.push(...(contradictionsNorm?.issues ?? []), ...(opportunitiesNorm?.issues ?? []));
        const contradictions = contradictionsNorm
          ? reconcileRelationshipRecords(contradictionsNorm, previous?.contradictions ?? [], "contradiction",
              ["belief_ids", "supporting_evidence_ids", "contradicting_evidence_ids"])
          : previous?.contradictions ?? [];
        const opportunities = opportunitiesNorm
          ? reconcileRelationshipRecords(opportunitiesNorm, previous?.opportunities ?? [], "opportunity", ["belief_ids"])
          : previous?.opportunities ?? [];
        const evidenceIssues: IntegrityIssue[] = [];
        const evidenceRecords = listOr(reads[3], previous?.evidence ?? [], "evidence", errors).map((item) => {
          const normalized = normalizeIdArray(item.belief_ids, `evidence:${item.id}.belief_ids`);
          evidenceIssues.push(...normalized.issues);
          return { ...item, belief_ids: normalized.value };
        });
        integrityIssues.push(...evidenceIssues);
        const evidence = reconcileRelationshipRecords({ value: evidenceRecords, issues: evidenceIssues },
          previous?.evidence ?? [], "evidence", ["belief_ids"]);

        const capturedAt = new Date().toISOString();
        const nextWithoutSignature: Omit<ObservatorySnapshot, "signature"> = {
          capturedAt,
          health: valueOr(reads[0], previous?.health ?? null, "health", errors),
          runner: valueOr(reads[1], previous?.runner ?? null, "runner", errors),
          signals: listOr(reads[2], previous?.signals ?? [], "signals", errors),
          evidence,
          workingMemory: valueOr(reads[4], previous?.workingMemory ?? null, "working memory", errors),
          beliefs: listOr(reads[5], previous?.beliefs ?? [], "beliefs", errors),
          predictions: listOr(reads[6], previous?.predictions ?? [], "predictions", errors),
          edges: listOr(reads[7], previous?.edges ?? [], "edges", errors),
          contradictions,
          curiosity: listOr(reads[9], previous?.curiosity ?? [], "curiosity", errors),
          sources: listOr(reads[10], previous?.sources ?? [], "sources", errors),
          approvals: listOr(reads[11], previous?.approvals ?? [], "approvals", errors),
          opportunities,
          outcomes: listOr(reads[13], previous?.outcomes ?? [], "outcomes", errors),
          learningEvents: listOr(reads[14], previous?.learningEvents ?? [], "learning events", errors),
          organism: valueOr(reads[15], previous?.organism ?? null, "organism cockpit", errors),
          selfState: valueOr(reads[16], previous?.selfState ?? null, "organism self-state", errors),
          organismCuriosity: valueOr(reads[17], previous?.organismCuriosity ?? [], "organism curiosity", errors),
          agencyActions: valueOr(reads[18], previous?.agencyActions ?? [], "organism agency", errors),
          quarantine: valueOr(reads[19], previous?.quarantine ?? [], "organism quarantine", errors),
          persistence: valueOr(reads[20], previous?.persistence ?? null, "organism persistence", errors),
          errors: [...errors, ...formatIntegrityErrors(integrityIssues)],
          integrityIssues,
          ...observationFreshness(capturedAt, previous?.verifiedAt ?? null, errors, integrityIssues),
        };
        const next: ObservatorySnapshot = {
          ...nextWithoutSignature,
          signature: signatureOf(nextWithoutSignature),
        };

        if (cancelled || generation !== generationRef.current) return;

        currentRef.current = next;
        setSnapshot(next);
        setHistory((existing) => {
          if (existing.at(-1)?.signature === next.signature) return existing;
          return [...existing, next].slice(-MAX_SNAPSHOTS);
        });
        setPollError(null);
        setLoading(false);
      } catch (error) {
        if (cancelled || generation !== generationRef.current) return;
        if (error instanceof Error && error.name === "AbortError") return;
        const message = error instanceof Error ? error.message : String(error);
        setPollError(message);
        if (previous) {
          const staleSnapshot: ObservatorySnapshot = {
            ...previous,
            errors: [...previous.errors.filter((entry) => !entry.startsWith("poll:")), `poll: ${message}`],
            stale: true,
          };
          staleSnapshot.signature = signatureOf(staleSnapshot);
          currentRef.current = staleSnapshot;
          setSnapshot(staleSnapshot);
          setHistory((existing) => existing.at(-1)?.signature === staleSnapshot.signature ? existing : [...existing, staleSnapshot].slice(-MAX_SNAPSHOTS));
        } else {
          errors.push(`poll: ${message}`);
          setLoading(false);
        }
      } finally {
        if (generation === generationRef.current) {
          inFlightRef.current = false;
          if (!cancelled) schedule();
        }
      }
    };

    const onVisibility = () => {
      if (cancelled || document.hidden) return;
      clearTimer();
      void poll();
    };

    void poll();
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelled = true;
      generationRef.current += 1;
      inFlightRef.current = false;
      abortRef.current?.abort();
      clearTimer();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  return { snapshot, history, loading, pollError };
}
