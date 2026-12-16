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
  observationSignature,
  hasIntegrityFailure,
  observationFreshness,
  readListEnvelope,
  reconcileRelationshipRecords,
  boundedSourceRead,
  sourceObservation,
  validateSourcePayload,
  unsafeProjectionIssues,
  OBSERVATION_SOURCES,
  type ObservationSource,
  type SourceObservations,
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
  return observationSignature(snapshot);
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

      const attemptedAt = new Date().toISOString();
      const received = new Map<ObservationSource, string>();
      const sourceObservations = {} as SourceObservations;
      const retainedFields = new Map<ObservationSource, string[]>();
      const markRetained = (source: ObservationSource) => (path: string) => {
        retainedFields.set(source, [...(retainedFields.get(source) ?? []), path]);
      };
      const read = <T,>(source: ObservationSource, promise: Promise<T>) =>
        boundedSourceRead(promise, controller.signal, () => received.set(source, new Date().toISOString()));
      const deadline = setTimeout(() => controller.abort(new Error("poll deadline exceeded")), POLL_DEADLINE_MS);
      const track = <T, R,>(source: ObservationSource, result: PromiseSettledResult<T>, fallback: R, project: () => R): R => {
        const errorStart = errors.length;
        const issueStart = integrityIssues.length;
        const raw = result.status === "fulfilled" ? result.value : undefined;
        const validation = result.status === "fulfilled" ? validateSourcePayload(source, raw) : ["read unavailable"];
        const unsafe = result.status === "fulfilled" ? unsafeProjectionIssues(source, raw) : [];
        const value = unsafe.length ? fallback : project();
        const details = [...validation, ...unsafe, ...errors.slice(errorStart), ...formatIntegrityErrors(integrityIssues.slice(issueStart))];
        const prior = previous?.sourceObservations?.[source];
        const usedFallback = details.length > 0 && value === fallback;
        const retained = !!prior?.displayedAt && usedFallback;
        const projected = result.status === "fulfilled" && !usedFallback && raw != null;
        sourceObservations[source] = sourceObservation(source, prior, attemptedAt, received.get(source) ?? null, raw, details, retained, retainedFields.get(source), projected);
        if (validation.length || unsafe.length) errors.push(...[...validation, ...unsafe].map(issue => `source:${source}: ${issue}`));
        return value;
      };
      try {
        const signal = controller.signal;
        const reads = await Promise.allSettled([
          read("health", getHealth(signal)),
          read("runner", fetchBff<RunnerStatus>("/runner/status", signal)),
          read("signals", listSignals(signal)),
          read("evidence", listEvidence(signal)),
          read("workingMemory", getWorkingMemoryObservation(signal)),
          read("beliefs", listBeliefs(signal)),
          read("predictions", listPredictions(signal)),
          read("edges", fetchBff<ListResponse<ObservedGraphEdge>>("/edges", signal)),
          read("contradictions", listContradictions(signal)),
          read("curiosity", listCuriosityTasks(signal)),
          read("sources", listSources(signal)),
          read("approvals", listApprovals(signal)),
          read("opportunities", listOpportunities(signal)),
          read("outcomes", listOutcomes(signal)),
          read("learningEvents", listLearningEvents(signal)),
          read("organism", getOrganismCockpit(signal)),
          read("selfState", getOrganismSelfState(signal)),
          read("organismCuriosity", listOrganismCuriosity(signal)),
          read("agencyActions", listOrganismAgencyActions(signal)),
          read("quarantine", listOrganismQuarantine(signal)),
          read("persistence", getOrganismPersistenceStatus(signal)),
        ] as const);
        clearTimeout(deadline);

        if (cancelled || generation !== generationRef.current) return;

        const contradictions = track("contradictions", reads[8], previous?.contradictions ?? [], () => {
          const fallback = previous?.contradictions ?? [];
          const raw = relationshipEnvelope(reads[8], "contradictions", errors, integrityIssues);
          if (raw === null) return fallback;
          const normalized = normalizeContradictionList<Contradiction>(raw);
          integrityIssues.push(...normalized.issues);
          return reconcileRelationshipRecords(normalized, fallback, "contradiction", ["belief_ids", "supporting_evidence_ids", "contradicting_evidence_ids"], markRetained("contradictions"));
        });
        const opportunities = track("opportunities", reads[12], previous?.opportunities ?? [], () => {
          const fallback = previous?.opportunities ?? [];
          const raw = relationshipEnvelope(reads[12], "opportunities", errors, integrityIssues);
          if (raw === null) return fallback;
          const normalized = normalizeOpportunityList<Opportunity>(raw);
          integrityIssues.push(...normalized.issues);
          return reconcileRelationshipRecords(normalized, fallback, "opportunity", ["belief_ids"], markRetained("opportunities"));
        });
        const evidence = track("evidence", reads[3], previous?.evidence ?? [], () => {
          const fallback = previous?.evidence ?? [];
          const rows = listOr(reads[3], fallback, "evidence", errors);
          if (rows === fallback) return fallback;
          const evidenceIssues: IntegrityIssue[] = [];
          const normalized = rows.map(item => {
            const result = normalizeIdArray(item.belief_ids, `evidence:${item.id}.belief_ids`);
            evidenceIssues.push(...result.issues);
            return { ...item, belief_ids: result.value };
          });
          integrityIssues.push(...evidenceIssues);
          return reconcileRelationshipRecords({ value: normalized, issues: evidenceIssues }, fallback, "evidence", ["belief_ids"], markRetained("evidence"));
        });

        const capturedAt = new Date().toISOString();
        const nextWithoutSignature: Omit<ObservatorySnapshot, "signature"> = {
          capturedAt,
          health: track("health", reads[0], previous?.health ?? null, () => valueOr(reads[0], previous?.health ?? null, "health", errors)),
          runner: track("runner", reads[1], previous?.runner ?? null, () => valueOr(reads[1], previous?.runner ?? null, "runner", errors)),
          signals: track("signals", reads[2], previous?.signals ?? [], () => listOr(reads[2], previous?.signals ?? [], "signals", errors)),
          evidence,
          workingMemory: track("workingMemory", reads[4], previous?.workingMemory ?? null, () => valueOr(reads[4], previous?.workingMemory ?? null, "working memory", errors)),
          beliefs: track("beliefs", reads[5], previous?.beliefs ?? [], () => listOr(reads[5], previous?.beliefs ?? [], "beliefs", errors)),
          predictions: track("predictions", reads[6], previous?.predictions ?? [], () => listOr(reads[6], previous?.predictions ?? [], "predictions", errors)),
          edges: track("edges", reads[7], previous?.edges ?? [], () => listOr(reads[7], previous?.edges ?? [], "edges", errors)),
          contradictions,
          curiosity: track("curiosity", reads[9], previous?.curiosity ?? [], () => listOr(reads[9], previous?.curiosity ?? [], "curiosity", errors)),
          sources: track("sources", reads[10], previous?.sources ?? [], () => listOr(reads[10], previous?.sources ?? [], "sources", errors)),
          approvals: track("approvals", reads[11], previous?.approvals ?? [], () => listOr(reads[11], previous?.approvals ?? [], "approvals", errors)),
          opportunities,
          outcomes: track("outcomes", reads[13], previous?.outcomes ?? [], () => listOr(reads[13], previous?.outcomes ?? [], "outcomes", errors)),
          learningEvents: track("learningEvents", reads[14], previous?.learningEvents ?? [], () => listOr(reads[14], previous?.learningEvents ?? [], "learning events", errors)),
          organism: track("organism", reads[15], previous?.organism ?? null, () => valueOr(reads[15], previous?.organism ?? null, "organism cockpit", errors)),
          selfState: track("selfState", reads[16], previous?.selfState ?? null, () => valueOr(reads[16], previous?.selfState ?? null, "organism self-state", errors)),
          organismCuriosity: track("organismCuriosity", reads[17], previous?.organismCuriosity ?? [], () => valueOr(reads[17], previous?.organismCuriosity ?? [], "organism curiosity", errors)),
          agencyActions: track("agencyActions", reads[18], previous?.agencyActions ?? [], () => valueOr(reads[18], previous?.agencyActions ?? [], "organism agency", errors)),
          quarantine: track("quarantine", reads[19], previous?.quarantine ?? [], () => valueOr(reads[19], previous?.quarantine ?? [], "organism quarantine", errors)),
          persistence: track("persistence", reads[20], previous?.persistence ?? null, () => valueOr(reads[20], previous?.persistence ?? null, "organism persistence", errors)),
          errors: [...errors, ...formatIntegrityErrors(integrityIssues)],
          integrityIssues,
          sourceObservations,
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
            sourceObservations: Object.fromEntries(Object.keys(OBSERVATION_SOURCES).map(key => {
              const source = key as ObservationSource;
              const prior = previous.sourceObservations?.[source];
              return [source, sourceObservation(source, prior, attemptedAt, null, undefined, ["poll assembly failed"], !!prior?.displayedAt)];
            })) as SourceObservations,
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
        clearTimeout(deadline);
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
