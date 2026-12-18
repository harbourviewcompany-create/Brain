"""Continuous cognition runner — inbox cycles + endogenous mind."""
from __future__ import annotations

import time
from dataclasses import dataclass, field
from datetime import timedelta
from typing import Any, Callable
from uuid import NAMESPACE_URL, UUID, uuid4, uuid5

from .cycle import CognitiveCycle, CognitiveStimulus
from .domain import Outcome
from .endogenous import ENDOGENOUS_SOURCE_KEY, EndogenousStimulus
from .logging_config import get_logger
from .mind_runtime import MindRuntime
from .prediction import Prediction

log = get_logger("runner")


@dataclass(slots=True)
class ContinuousCognitionRunner:
    cycle: CognitiveCycle
    inbox: Any
    cycle_runs: Any
    idle_sleep_seconds: float = 1.0
    max_attempts: int = 5
    enable_endogenous: bool = True
    mind: MindRuntime = field(default_factory=MindRuntime)
    status_provider: Callable[[], dict[str, Any]] | None = None
    learning: Any | None = None
    auto_predict: bool = True
    night_check_every: int = 3
    _idle_cycles: int = 0
    execution_reservation: tuple[str, int] | None = None

    def _progress(self, phase: str, *, inbox_id=None, cycle_id=None) -> None:
        report = getattr(self.inbox, "report_progress", None)
        if self.execution_reservation is not None and callable(report):
            report(self.execution_reservation, phase, inbox_id=inbox_id, cycle_id=cycle_id)

    def run_once(self) -> bool:
        acquire = getattr(self.inbox, "acquire_execution", None)
        if self.execution_reservation is None and callable(acquire):
            reservation = acquire()
            if reservation is None:
                return False
            self.execution_reservation = reservation
            try:
                self._progress("rehydrating")
                self.cycle._belief_cache.clear()
                self.cycle.hydrate_beliefs(from_checkpoint=False)
                result = self._run_once_owned()
                self._progress("tick_finished")
                self.inbox.release_execution(reservation)
                self.drain_deferred_learning()
                return result
            finally:
                # On failure retain durable ownership for reconciliation.
                self.execution_reservation = None
        return self._run_once_owned()

    def drain_deferred_learning(self) -> dict[str, Any]:
        store = getattr(self.learning, "predictions", None)
        drain = getattr(store, "drain_deferred_outcome", None)
        if not callable(drain):
            return {"supported": False}
        try:
            result = drain(self.learning)
            return {"supported": True, "processed": int(result is not None)}
        except Exception as exc:
            # The atomic receipt transaction rolls back, or a subsequent
            # attempt can reconcile its committed receipt. Never guess success.
            log.exception("deferred learning attempt did not complete")
            return {"supported": True, "processed": 0, "error": type(exc).__name__}

    def _claim_next(self) -> dict[str, Any] | None:
        if self.execution_reservation is not None:
            return self.inbox.claim_next(self.execution_reservation)
        return self.inbox.claim_next()

    def _run_once_owned(self) -> bool:
        self._progress("checking_queue")
        item = self._claim_next()
        if item is None:
            if not self.enable_endogenous:
                return False
            return self._run_endogenous()
        return self._process_inbox_item(item)

    def _process_inbox_item(self, item: dict[str, Any]) -> bool:
        durable_completion = getattr(self.inbox, "complete_cycle", None)
        prediction_committed = False
        try:
            self._progress("claim_processing", inbox_id=item["id"])
            payload = dict(item.get("payload") or {})
            metadata = dict(payload.get("metadata") or {})
            if callable(durable_completion):
                metadata["inbox_id"] = str(item["id"])
                metadata["claim_attempt"] = int(item["attempts"])
            stimulus = CognitiveStimulus(
                    content=item["content"],
                    source_id=item["source_key"],
                    claim=item["claim"],
                    source_reliability=float(payload.get("source_reliability", 0.5)),
                    supports=bool(payload.get("supports", True)),
                    belief_id=UUID(str(payload["belief_id"])) if payload.get("belief_id") else None,
                    belief_statement=payload.get("belief_statement"),
                    belief_confidence=float(payload.get("belief_confidence", 0.5)),
                    commercial_upside=float(payload.get("commercial_upside", 0.0)),
                    novelty=float(payload.get("novelty", 0.5)),
                    urgency=float(payload.get("urgency", 0.0)),
                    contradiction_value=float(payload.get("contradiction_value", 0.0)),
                    uncertainty_reduction=float(payload.get("uncertainty_reduction", 0.5)),
                    noise_probability=float(payload.get("noise_probability", 0.2)),
                    operator_burden=float(payload.get("operator_burden", 0.0)),
                    metadata=metadata,
                )
            stage = getattr(self.inbox, "stage_cycle", None)
            if self.execution_reservation is not None and callable(stage):
                # Current Turso heartbeat uses the core event-only cycle.
                # Reject other persistence/learning configurations rather than
                # allowing side writes to escape the staged transaction.
                if (self.cycle.learning is not None or self.cycle.checkpoint_store is not None
                        or callable(getattr(self.cycle.event_store, "save", None))):
                    raise RuntimeError("unsupported staged cycle persistence configuration")
                self._progress("staging", inbox_id=item["id"])
                staged = stage(self.execution_reservation)
                if hasattr(staged, "progress"):
                    staged.progress = lambda event: self._progress(
                        event.event_type, inbox_id=item["id"], cycle_id=event.correlation_id)
                original = self.cycle.event_store
                self.cycle.event_store = staged
                try:
                    self.cycle._belief_cache.clear()
                    self.cycle.hydrate_beliefs(from_checkpoint=False)
                    self._progress("computing", inbox_id=item["id"])
                    result = self.cycle.process(stimulus)
                finally:
                    self.cycle.event_store = original
                self._progress("committing", inbox_id=item["id"], cycle_id=result.cycle_id)
                if self.auto_predict and self.learning is not None:
                    self.inbox.commit_staged_cycle(self.execution_reservation, item, result, staged,
                                                   prediction_service=self.learning)
                    prediction_committed = True
                else:
                    self.inbox.commit_staged_cycle(self.execution_reservation, item, result, staged)
                self._progress("committed", inbox_id=item["id"], cycle_id=result.cycle_id)
            else:
                result = self.cycle.process(stimulus)
                if callable(durable_completion):
                    durable_completion(item, result)
            if callable(durable_completion):
                self.cycle_runs.save(item["id"], result)
            else:
                self.cycle_runs.save(item["id"], result)
                self.inbox.complete(item["id"])
            self._progress("post_cycle", inbox_id=item["id"], cycle_id=result.cycle_id)
            self._after_cycle(
                result,
                claim=item["claim"],
                content=item["content"],
                source_key=item["source_key"],
                prediction_committed=prediction_committed,
            )
            return True
        except Exception as exc:
            if callable(durable_completion):
                # Preserve any partially committed cognitive effects for audit;
                # never repeat an ambiguous claim. A completed row is immutable.
                if self.execution_reservation is not None:
                    self.inbox.fail_claim(item, type(exc).__name__, self.execution_reservation)
                else:
                    self.inbox.fail_claim(item, type(exc).__name__)
                log.exception("durable cognitive claim failed", extra={"inbox_id": str(item["id"])})
                # Do not let the enclosing heartbeat release ownership or
                # continue another cycle after ambiguous effects.
                raise
            attempts = int(item.get("attempts") or 0)
            if attempts + 1 >= self.max_attempts:
                self.inbox.fail(item["id"], str(exc), retry=False)
            else:
                self.inbox.fail(item["id"], str(exc), retry=True)
            return True

    def _run_endogenous(self) -> bool:
        self._progress("endogenous")
        self._idle_cycles += 1
        beliefs = list(getattr(self.cycle, "_belief_cache", {}).values())
        status = self.status_provider() if self.status_provider else {}
        phase = getattr(getattr(self.cycle, "circadian", None), "phase", None)
        wm_items = self._wm_items()
        if self._idle_cycles % max(1, self.night_check_every) == 0:
            self._maybe_night_phase(beliefs)

        thought = self.mind.next_endogenous_stimulus(
            beliefs=beliefs,
            working_memory_items=wm_items or None,
            self_status=status,
            circadian_phase=phase,
        )
        if thought is None:
            return False

        if callable(getattr(self.inbox, "complete_cycle", None)):
            # A generated thought must enter the same durable queue and acquire
            # a database claim before processing, just like an observation.
            self.inbox.enqueue(
                source_key=thought.source_key, content=thought.content,
                claim=thought.claim, payload=thought.as_inbox_payload(),
            )
            item = self._claim_next()
            return self._process_inbox_item(item) if item is not None else False

        inbox_id = self._enqueue_thought(thought)
        try:
            result = self.cycle.process(
                CognitiveStimulus(
                    content=thought.content,
                    source_id=thought.source_key,
                    claim=thought.claim,
                    source_reliability=thought.source_reliability,
                    supports=True,
                    belief_statement=thought.claim,
                    belief_confidence=0.45,
                    commercial_upside=0.0,
                    novelty=thought.novelty,
                    urgency=thought.urgency,
                    contradiction_value=thought.contradiction_value,
                    uncertainty_reduction=thought.uncertainty_reduction,
                    noise_probability=0.05,
                    operator_burden=0.0,
                    metadata=thought.as_inbox_payload().get("metadata") or {},
                )
            )
            if hasattr(self.cycle_runs, "save") and inbox_id is not None:
                try:
                    self.cycle_runs.save(inbox_id, result)
                except Exception:
                    log.exception("cycle run record could not be saved", extra={"inbox_id": str(inbox_id)})
            if inbox_id is not None and hasattr(self.inbox, "complete"):
                try:
                    self.inbox.complete(inbox_id)
                except Exception:
                    log.exception("inbox item could not be completed", extra={"inbox_id": str(inbox_id)})
            self._after_cycle(
                result,
                claim=thought.claim,
                content=thought.content,
                source_key=thought.source_key,
            )
            return True
        except Exception:
            log.exception("endogenous cycle failed", extra={"inbox_id": str(inbox_id)})
            if inbox_id is not None and hasattr(self.inbox, "fail"):
                try:
                    self.inbox.fail(inbox_id, "endogenous_cycle_failed", retry=False)
                except Exception:
                    log.exception("inbox item could not be marked failed", extra={"inbox_id": str(inbox_id)})
            return False

    def _after_cycle(self, result: Any, *, claim: str, content: str, source_key: str,
                     prediction_committed: bool = False) -> None:
        beliefs = list(getattr(self.cycle, "_belief_cache", {}).values())
        self.mind.try_auto_resolve_from_claim(claim, content)
        try:
            self.mind.broadcast_focus(
                title=claim[:120],
                content=content[:500],
                salience=0.55,
                novelty=0.5,
                urgency=0.3,
                source_refs=[source_key or ENDOGENOUS_SOURCE_KEY],
            )
        except Exception:
            log.exception("focus broadcast failed", extra={"source_key": source_key})
        if self.auto_predict and self.learning is not None and not prediction_committed:
            self._emit_prediction(claim=claim, result=result, source_key=source_key)
        self._update_self_model(claim=claim, beliefs=beliefs)
        try:
            self.mind.refresh_policy(
                belief_count=len(beliefs),
                open_curiosity=self.mind.curiosity_open_count(),
                overload_hint=float((self.status_provider() or {}).get("resource_pressure") or 0.0),
            )
        except Exception:
            log.exception("policy refresh failed")

    def _emit_prediction(self, *, claim: str, result: Any, source_key: str) -> None:
        if self.learning is None:
            return
        statement = (claim or "").strip() or "next observation supports current focus"
        try:
            pred = Prediction(
                statement=f"Endogenous forecast: observation will support [{statement}]",
                expected_value=0.55,
                confidence=0.45,
                horizon=timedelta(hours=24),
                source_keys=[ENDOGENOUS_SOURCE_KEY],
                metadata={
                    "endogenous": True,
                    "claim": statement[:200],
                    "cycle_id": str(getattr(result, "id", "")),
                    "source_key": source_key,
                },
            )
            if hasattr(self.learning, "create_prediction"):
                if self.execution_reservation is None:
                    self.learning.create_prediction(pred)
                else:
                    self.learning.create_prediction(pred, reservation=self.execution_reservation)
            elif hasattr(self.learning, "emit_prediction"):
                self.learning.emit_prediction(pred)
        except Exception:
            log.exception("auto-prediction emission failed", extra={"source_key": source_key})

    def inject_outcome(
        self,
        *,
        value_created: float = 0.5,
        prediction_accuracy: float = 0.5,
        operator_time_cost: float = 0.0,
        source_keys: list[str] | None = None,
        edge_ids: list | None = None,
        action_id=None,
        prediction_id=None,
        outcome_id: UUID | None = None,
    ) -> Any:
        if self.learning is None:
            return None
        identity = outcome_id or uuid4()
        outcome = Outcome(
            id=identity,
            action_id=action_id or uuid5(NAMESPACE_URL, f"brain:runner-outcome-action:v1:{identity}"),
            value_created=value_created,
            prediction_accuracy=prediction_accuracy,
            operator_time_cost=operator_time_cost,
            source_keys=list(source_keys or [ENDOGENOUS_SOURCE_KEY]),
            edge_ids=list(edge_ids or []),
            prediction_id=prediction_id if prediction_id is not None else None,
        )
        durable = getattr(getattr(self.learning, "predictions", None), "enqueue_deferred_outcome", None)
        if callable(durable):
            options = dict(prediction_id=prediction_id, edge_ids=list(edge_ids or []) or None,
                           source_keys=list(source_keys or [ENDOGENOUS_SOURCE_KEY]), evidence_id=None)
            # Submission failures must be visible; never acknowledge work that
            # may not have been accepted. Once accepted, only the durable queue
            # can authorize subsequent attempts, not the disposable buffer.
            operation_id = durable(self.learning, outcome, **options)
            try:
                result = self.learning.predictions.execute_deferred_outcome(self.learning, operation_id)
            except Exception:
                log.exception("accepted deferred outcome remains pending", extra={"outcome_id": str(identity)})
                return None
            self.mind.buffer_outcome(outcome)
            return result
        try:
            if hasattr(self.learning, "record_outcome"):
                result = self.learning.record_outcome(
                    outcome,
                    prediction_id=prediction_id,
                    edge_ids=list(edge_ids or []) or None,
                    source_keys=list(source_keys or [ENDOGENOUS_SOURCE_KEY]),
                )
            elif hasattr(self.learning, "inject_outcome"):
                result = self.learning.inject_outcome(outcome)
            else:
                result = None
            self.mind.buffer_outcome(outcome)
            return result
        except Exception:
            log.exception("outcome attribution failed; buffering for retry")
            try:
                self.mind.buffer_outcome(outcome)
            except Exception:
                log.exception("outcome could not be buffered and is lost")
            return None

    def _maybe_night_phase(self, beliefs: list[Any]) -> None:
        phase = getattr(getattr(self.cycle, "circadian", None), "phase", None)
        if phase is None:
            return
        try:
            self.mind.run_night_phase(
                circadian_phase=phase,
                beliefs=beliefs,
                event_store=getattr(self.cycle, "event_store", None)
                or getattr(self, "event_store", None),
                learning=self.learning,
            )
        except Exception:
            log.exception("night phase failed")

    def _update_self_model(self, *, claim: str, beliefs: list[Any]) -> None:
        try:
            sm = self.mind.self_model
            contested = sum(
                1
                for b in beliefs
                if getattr(b, "state", None) is not None
                and "contest" in str(getattr(b, "state", "")).lower()
            )
            unknowns = sum(len(getattr(b, "unknowns", None) or []) for b in beliefs)
            n = max(1, len(beliefs))
            sm.create_snapshot(
                current_focus_summary=(claim or self.mind._active_focus or "endogenous")[:200],
                belief_count=len(beliefs),
                uncertainty_load=min(1.0, unknowns / (n * 2)),
                contradiction_load=min(1.0, contested / n),
                curiosity_pressure=min(1.0, self.mind.curiosity_open_count() / 5),
                memory_pressure=min(1.0, len(beliefs) / 50),
                action_backlog_pressure=float(
                    (self.status_provider() or {}).get("resource_pressure") or 0.0
                ),
            )
        except Exception:
            log.exception("self-model update failed", extra={"claim": claim[:120]})

    def _wm_items(self) -> list[Any]:
        wm = getattr(self.cycle, "working_memory", None)
        if wm is None:
            return []
        if hasattr(wm, "items"):
            return list(wm.items)[:12]
        if hasattr(wm, "snapshot"):
            try:
                snap = wm.snapshot()
                if isinstance(snap, dict):
                    return list(snap.get("items") or [])[:12]
                return list(snap)[:12] if snap else []
            except Exception:
                log.exception("working-memory snapshot unavailable")
                return []
        return []

    def _enqueue_thought(self, thought: EndogenousStimulus) -> Any:
        if not hasattr(self.inbox, "enqueue"):
            return None
        try:
            payload = thought.as_inbox_payload()
            return self.inbox.enqueue(
                source_key=thought.source_key,
                content=thought.content,
                claim=thought.claim,
                payload=payload,
            )
        except Exception:
            log.exception("endogenous thought could not be enqueued")
            return None

    def run_forever(self) -> None:
        while True:
            if not self.run_once():
                time.sleep(self.idle_sleep_seconds)
