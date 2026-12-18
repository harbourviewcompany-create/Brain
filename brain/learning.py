from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta
from math import isfinite
import json
from typing import Any, Callable, Protocol
from uuid import NAMESPACE_URL, UUID, uuid5

from .attribution import LearningResult, OutcomeAttribution
from .domain import Edge, Outcome, utcnow
from .events import BrainEvent
from .prediction import Prediction, PredictionEngine, PredictionStatus
from .scheduler import CognitiveTask


class EventAppender(Protocol):
    def append(self, event: BrainEvent) -> None: ...


class PredictionRepository(Protocol):
    def save(self, prediction: Prediction) -> None: ...
    def get(self, prediction_id: UUID) -> Prediction | None: ...


class EdgeRepository(Protocol):
    def get_edge(self, edge_id: UUID) -> Edge | None: ...
    def upsert_edge(self, edge: Edge) -> None: ...
    def delete_edge(self, edge_id: UUID) -> None: ...


class AttributionRepository(Protocol):
    def save_attribution(self, result: LearningResult) -> None: ...


class SourceRepository(Protocol):
    def apply_utility_delta(self, source_key: str, delta: float) -> None: ...


def _prediction_payload(prediction: Prediction) -> dict[str, Any]:
    return {
        "statement": prediction.statement,
        "expected_value": prediction.expected_value,
        "confidence": prediction.confidence,
        "horizon_seconds": int(prediction.horizon.total_seconds()),
        "belief_id": str(prediction.belief_id) if prediction.belief_id else None,
        "action_id": str(prediction.action_id) if prediction.action_id else None,
        "edge_ids": [str(e) for e in prediction.edge_ids],
        "source_keys": list(prediction.source_keys),
        "status": str(prediction.status),
        "resolve_by": prediction.resolve_by.isoformat() if prediction.resolve_by else None,
        "resolved_at": prediction.resolved_at.isoformat() if prediction.resolved_at else None,
        "metadata": dict(prediction.metadata),
    }


def prediction_for_task(
    task: CognitiveTask,
    *,
    belief_id: UUID | None,
    cycle_id: UUID,
    source_id: str,
    horizon: timedelta | None = None,
    engine: PredictionEngine | None = None,
) -> Prediction:
    engine = engine or PredictionEngine()
    expected = float(max(0.0, min(1.0, task.utility)))
    confidence = float(max(0.05, min(0.95, 0.4 + 0.5 * task.utility)))
    return engine.create(
        f"Task {task.name} yields value",
        expected_value=expected,
        confidence=confidence,
        horizon=horizon or timedelta(hours=24),
        belief_id=belief_id,
        action_id=task.id,
        source_keys=[source_id] if source_id else [],
        metadata={
            "task_name": task.name,
            "cycle_id": str(cycle_id),
            "payload": dict(task.payload),
            "auto": True,
        },
    )


def emit_predictions_for_selected_tasks(
    learning: "LearningService",
    selected: list[CognitiveTask],
    *,
    belief_id: UUID | None,
    cycle_id: UUID,
    source_id: str,
    engine: PredictionEngine | None = None,
) -> dict[UUID, UUID]:
    mapping: dict[UUID, UUID] = {}
    engine = engine or PredictionEngine()
    for task in selected:
        pred = prediction_for_task(
            task,
            belief_id=belief_id,
            cycle_id=cycle_id,
            source_id=source_id,
            engine=engine,
        )
        learning.create_prediction(pred)
        mapping[task.id] = pred.id
    return mapping


def attribute_capital_or_result_outcome(
    learning: "LearningService",
    *,
    action_id: UUID,
    value_created: float,
    prediction_id: UUID | None = None,
    source_keys: list[str] | None = None,
    operator_time_cost: float = 0.0,
    prediction_accuracy: float | None = None,
    open_by_action: dict[UUID, UUID] | None = None,
) -> LearningResult:
    pid = prediction_id
    if pid is None and open_by_action is not None:
        pid = open_by_action.get(action_id)
    accuracy = prediction_accuracy
    if accuracy is None:
        accuracy = max(0.0, min(1.0, abs(float(value_created))))
    outcome = Outcome(
        action_id=action_id,
        value_created=float(value_created),
        operator_time_cost=float(operator_time_cost),
        prediction_accuracy=float(accuracy),
        prediction_id=pid,
        source_keys=list(source_keys or []),
    )
    return learning.record_outcome(
        outcome,
        prediction_id=pid,
        source_keys=list(source_keys or []) or None,
    )


class LearningService:
    """Orchestrates prediction lifecycle, outcome attribution, ledger events, and persistence."""

    def __init__(
        self,
        event_store: EventAppender,
        *,
        predictions: PredictionRepository | None = None,
        edges: EdgeRepository | None = None,
        attributions: AttributionRepository | None = None,
        sources: SourceRepository | None = None,
        attribution_engine: OutcomeAttribution | None = None,
        prediction_engine: PredictionEngine | None = None,
    ) -> None:
        self.event_store = event_store
        self.predictions = predictions
        self.edges = edges
        self.attributions = attributions
        self.sources = sources
        self.attribution_engine = attribution_engine or OutcomeAttribution()
        self.prediction_engine = prediction_engine or PredictionEngine()

    def create_prediction(self, prediction: Prediction,
                          *, reservation: tuple[str, int] | None = None) -> Prediction:
        atomic_create = getattr(self.predictions, "create_with_event", None)
        if callable(atomic_create):
            if reservation is None:
                atomic_create(prediction, self.event_store, _prediction_payload(prediction))
            else:
                atomic_create(prediction, self.event_store, _prediction_payload(prediction),
                              reservation=reservation)
            return prediction
        if reservation is not None:
            raise ValueError("prediction store does not support fenced creation")
        if self.predictions is not None:
            self.predictions.save(prediction)
        self.event_store.append(
            BrainEvent("prediction.created", "prediction", prediction.id, _prediction_payload(prediction))
        )
        return prediction

    def record_outcome(
        self,
        outcome: Outcome,
        *,
        edge_ids: list[UUID] | None = None,
        prediction_id: UUID | None = None,
        source_keys: list[str] | None = None,
        evidence_id: UUID | None = None,
    ) -> LearningResult:
        atomic = getattr(self.predictions, "record_outcome_atomic", None)
        options = dict(edge_ids=edge_ids, prediction_id=prediction_id,
                       source_keys=source_keys, evidence_id=evidence_id)
        if callable(atomic):
            return atomic(self, outcome, **options)
        result = self._compute_outcome(outcome, engine=self.attribution_engine, **options)

        if result.resolution is not None and self.predictions is not None:
            self.predictions.save(result.resolution.prediction)

        if self.edges is not None:
            for edge in result.updated_edges:
                self.edges.upsert_edge(edge)
            for pruned_id in result.pruned_edge_ids:
                self.edges.delete_edge(pruned_id)

        if self.attributions is not None:
            self.attributions.save_attribution(result)

        if self.sources is not None:
            for key, delta in result.attribution.source_deltas.items():
                self.sources.apply_utility_delta(key, delta)

        self._emit_learning_events(outcome, result)
        return result

    def _compute_outcome(
        self, outcome: Outcome, *, engine: OutcomeAttribution,
        edge_ids: list[UUID] | None = None, prediction_id: UUID | None = None,
        source_keys: list[str] | None = None, evidence_id: UUID | None = None,
    ) -> LearningResult:
        resolved_prediction: Prediction | None = None
        pid = prediction_id or outcome.prediction_id
        if pid is not None and self.predictions is not None:
            resolved_prediction = self.predictions.get(pid)
            if resolved_prediction is None:
                raise KeyError(f"prediction_not_found:{pid}")
            if resolved_prediction.status is not PredictionStatus.OPEN:
                raise ValueError(f"prediction_not_open:{pid}")

        ids = list(edge_ids or outcome.edge_ids or [])
        if resolved_prediction is not None:
            for eid in resolved_prediction.edge_ids:
                if eid not in ids:
                    ids.append(eid)

        edge_objs: list[Edge] = []
        if self.edges is not None:
            for eid in ids:
                edge = self.edges.get_edge(eid)
                if edge is not None:
                    edge_objs.append(edge)

        return engine.attribute(
            outcome,
            edges=edge_objs,
            prediction=resolved_prediction,
            source_keys=source_keys or outcome.source_keys or None,
            evidence_id=evidence_id,
        )

    def expire_due_predictions(self, *, now=None) -> list[Prediction]:
        now = now or utcnow()
        expired: list[Prediction] = []
        if self.predictions is None or not hasattr(self.predictions, "list_open"):
            return expired
        for pred in self.predictions.list_open():  # type: ignore[attr-defined]
            updated = self.prediction_engine.expire(pred, now=now)
            if updated.status is PredictionStatus.EXPIRED and pred.status is PredictionStatus.OPEN:
                atomic_expire = getattr(self.predictions, "expire_with_event", None)
                if callable(atomic_expire):
                    if atomic_expire(pred, updated, self.event_store, _prediction_payload(updated)):
                        expired.append(updated)
                else:
                    self.predictions.save(updated)
                    self.event_store.append(
                        BrainEvent(
                            "prediction.expired",
                            "prediction",
                            updated.id,
                            _prediction_payload(updated),
                        )
                    )
                    expired.append(updated)
        return expired

    def _emit_learning_events(self, outcome: Outcome, result: LearningResult, *, append=None) -> None:
        append = append or self.event_store.append
        append(
            BrainEvent(
                "outcome.recorded",
                "outcome",
                outcome.id,
                {
                    "action_id": str(outcome.action_id),
                    "value_created": outcome.value_created,
                    "operator_time_cost": outcome.operator_time_cost,
                    "prediction_accuracy": outcome.prediction_accuracy,
                    "trust_impact": outcome.trust_impact,
                    "legal_risk": outcome.legal_risk,
                    "prediction_id": str(outcome.prediction_id) if outcome.prediction_id else None,
                    "edge_ids": [str(e) for e in outcome.edge_ids],
                    "source_keys": list(outcome.source_keys),
                },
            )
        )

        if result.resolution is not None:
            pred = result.resolution.prediction
            append(
                BrainEvent(
                    "prediction.resolved",
                    "prediction",
                    pred.id,
                    {
                        **_prediction_payload(pred),
                        "error": result.resolution.error,
                        "signed_error": result.resolution.signed_error,
                        "reward_signal": result.resolution.reward_signal,
                        "outcome_id": str(outcome.id),
                    },
                )
            )

        for event in result.rewire_events:
            append(
                BrainEvent(
                    "graph.edge_rewired",
                    "edge",
                    event.target_id,
                    {
                        "operation": str(event.operation),
                        "reason": event.reason,
                        "previous": event.previous,
                        "current": event.current,
                        "evidence_ids": [str(e) for e in event.evidence_ids],
                        "rewire_event_id": str(event.id),
                    },
                )
            )

        attr = result.attribution
        append(
            BrainEvent(
                "learning.attribution_recorded",
                "attribution",
                attr.id,
                {
                    "outcome_id": str(attr.outcome_id),
                    "prediction_id": str(attr.prediction_id) if attr.prediction_id else None,
                    "edge_ids": [str(e) for e in attr.edge_ids],
                    "source_keys": list(attr.source_keys),
                    "reward_score": attr.reward_score,
                    "prediction_error": attr.prediction_error,
                    "edge_deltas": dict(attr.edge_deltas),
                    "source_deltas": dict(attr.source_deltas),
                    "source_delta_kind": "commercial_utility_not_factual_accuracy",
                    "rationale": list(attr.rationale),
                    "pruned_edge_ids": [str(e) for e in result.pruned_edge_ids],
                },
            )
        )


@dataclass(frozen=True, slots=True)
class FactualAssertion:
    """A source's recorded, time-scoped assertion of a binary proposition."""
    claim_id: str
    domain: str
    source_key: str
    origin_id: str
    evidence_ref: str
    asserted: bool


@dataclass(frozen=True, slots=True)
class IndependentResolution:
    """Result returned by an explicitly authorized resolution provider."""
    claim_id: str
    truth: bool
    verifier_key: str
    origin_id: str
    evidence_ref: str


class FactualSourceLearning:
    """Event-sourced factual reliability; commercial rewards never enter it.

    A trusted resolver must be supplied by the composition root. The resolver
    is responsible for actual evidence verification, including independence;
    distinct IDs alone cannot prove it. No default live verifier or public
    write endpoint is provided. Historical utility scores are not priors.
    """
    event_type = "epistemic.claim_resolved"

    def __init__(self, event_store: Any, *,
                 resolver: Callable[[FactualAssertion], IndependentResolution | None] | None = None,
                 allowed_verifiers: frozenset[str] = frozenset()) -> None:
        self.event_store = event_store
        self.resolver = resolver
        self.allowed_verifiers = allowed_verifiers

    @staticmethod
    def _identifier(value: str) -> str:
        if not isinstance(value, str) or not value.strip() or len(value) > 512:
            raise ValueError("invalid factual identity or provenance")
        if value != value.strip():
            raise ValueError("noncanonical factual identity or provenance")
        return value

    @classmethod
    def _key(cls, source_key: str, domain: str, claim_id: str) -> UUID:
        parts = [cls._identifier(x) for x in (source_key, domain, claim_id)]
        return uuid5(NAMESPACE_URL, "brain:factual-resolution:" + json.dumps(parts))

    def _history(self) -> dict[UUID, dict[str, Any]]:
        records: dict[UUID, dict[str, Any]] = {}
        for event in self.event_store.read_all():
            if event.event_type != self.event_type:
                continue
            previous = records.get(event.aggregate_id)
            if previous is not None and previous != event.payload:
                raise ValueError("conflicting factual resolution history")
            records[event.aggregate_id] = dict(event.payload)
        return records

    def record(self, assertion: FactualAssertion) -> bool:
        if self.resolver is None:
            raise PermissionError("independent resolution provider not configured")
        for field in (assertion.claim_id, assertion.domain, assertion.source_key,
                      assertion.origin_id, assertion.evidence_ref):
            self._identifier(field)
        if type(assertion.asserted) is not bool:
            raise ValueError("binary assertion required")
        resolution = self.resolver(assertion)
        if resolution is None:
            return False
        for field in (resolution.claim_id, resolution.verifier_key,
                      resolution.origin_id, resolution.evidence_ref):
            self._identifier(field)
        if (resolution.claim_id != assertion.claim_id
                or type(resolution.truth) is not bool
                or resolution.verifier_key not in self.allowed_verifiers
                or resolution.verifier_key == assertion.source_key
                or resolution.origin_id == assertion.origin_id
                or resolution.evidence_ref == assertion.evidence_ref):
            raise ValueError("resolution is not independently admissible")
        key = self._key(assertion.source_key, assertion.domain, assertion.claim_id)
        payload = {
            "claim_id": assertion.claim_id, "domain": assertion.domain,
            "source_key": assertion.source_key, "source_origin": assertion.origin_id,
            "source_evidence_ref": assertion.evidence_ref, "asserted": assertion.asserted,
            "truth": resolution.truth, "verifier_key": resolution.verifier_key,
            "verification_origin": resolution.origin_id,
            "verification_evidence_ref": resolution.evidence_ref,
            "correct": assertion.asserted == resolution.truth,
            "scope": "time_scoped_binary_claim", "policy": "beta_2_2_v1",
        }
        prior = self._history().get(key)
        if prior is not None:
            if prior != payload:
                raise ValueError("conflicting resolution; adjudication required")
            return False
        self.event_store.append(BrainEvent(
            self.event_type, "factual_resolution", key, payload, id=key,
        ))
        # An append-only adapter may ignore duplicate event IDs. Verify the
        # canonical winner, so conflicting concurrent writers cannot report
        # that their different adjudication was persisted.
        if self._history().get(key) != payload:
            raise ValueError("factual resolution was not persisted or conflicts")
        return True

    def reliability(self, source_key: str, domain: str, *, default: float = 0.65,
                    min_samples: int = 5, recent_window: int | None = None) -> float:
        return self.reliability_profile(domain, default=default, min_samples=min_samples,
                                        recent_window=recent_window).get(source_key, default)

    def reliability_profile(self, domain: str, *, default: float = 0.65,
                            min_samples: int = 5,
                            recent_window: int | None = None) -> dict[str, float]:
        """Replay-derived reliability, optionally using the most recent adjudications.

        Windowing is an experimental policy; historical events are never deleted.
        Use ledger replay order (resolution arrival), not claimed observation date.
        Unknown domains retain the caller's explicit fallback.
        """
        if (not isfinite(default) or not 0 <= default <= 1 or min_samples < 1
                or (recent_window is not None and recent_window < min_samples)):
            raise ValueError("invalid reliability policy")
        histories: dict[str, list[bool]] = {}
        for row in self._history().values():
            if row["domain"] == domain:
                histories.setdefault(row["source_key"], []).append(row["correct"] is True)
        profile = {}
        for source, values in histories.items():
            if recent_window is not None:
                values = values[-recent_window:]
            profile[source] = ((2 + sum(values)) / (4 + len(values))
                               if len(values) >= min_samples else default)
        return profile


    def conditional_profile(self, domain: str) -> tuple[tuple[float, float], dict[str, tuple[float, float]]]:
        """Experimental sensitivity/specificity estimates with domain shrinkage.

        Each class is calibrated separately against released reference truth.
        The pooled Beta(2,2) rate is a neutral cold-start when no labels exist;
        four pseudo-observations from other sources shrink sparse estimates.
        This assumes comparable tasks within a domain, not source independence.
        """
        counts: dict[str, list[int]] = {}
        for row in self._history().values():
            if row["domain"] != domain:
                continue
            values = counts.setdefault(row["source_key"], [0, 0, 0, 0])
            # [true positives, positive cases, true negatives, negative cases]
            index = 0 if row["truth"] is True else 2
            values[index] += int(row["correct"] is True)
            values[index + 1] += 1
        totals = [sum(values[i] for values in counts.values()) for i in range(4)]
        pooled = ((2 + totals[0]) / (4 + totals[1]),
                  (2 + totals[2]) / (4 + totals[3]))
        profiles = {}
        for source, values in counts.items():
            rates = []
            for i in (0, 2):
                other_rate = (2 + totals[i] - values[i]) / (4 + totals[i+1] - values[i+1])
                rates.append((values[i] + 4 * other_rate) / (values[i+1] + 4))
            profiles[source] = (rates[0], rates[1])
        return pooled, profiles


def conditional_binary_posterior(
    prior: float, observations: list[tuple[bool, float, float]], *,
    effective_terms: int | None = None,
) -> float:
    """Candidate asymmetric likelihood; optional fixed tempering of total evidence.

    Tuples are (reported positive, sensitivity, specificity). Distinct worker
    identities do not establish independence; tempering is a conservative
    comparison policy, not an estimate of correlation.
    """
    from math import exp, log

    def bounded(value: float) -> float:
        if not isfinite(value) or not 0 <= value <= 1:
            raise ValueError("invalid probability")
        return min(1 - 1e-9, max(1e-9, value))

    if effective_terms is not None and effective_terms < 1:
        raise ValueError("invalid effective term budget")
    p = bounded(prior)
    total = 0.0
    for asserted, sensitivity, specificity in observations:
        if type(asserted) is not bool:
            raise ValueError("binary assertion required")
        sens, spec = bounded(sensitivity), bounded(specificity)
        total += log(sens / (1 - spec)) if asserted else log((1 - sens) / spec)
    scale = min(1.0, effective_terms / len(observations)) if effective_terms and observations else 1.0
    odds = log(p / (1 - p)) + total * scale
    return 1 / (1 + exp(-max(-700, min(700, odds))))


def binary_posterior(prior: float, observations: list[tuple[bool, float]]) -> float:
    """Candidate symmetric binary likelihood model for independent origins.

    Not a default replacement for BeliefEngine; benchmark before promotion.
    Each accuracy is P(report correct | truth) under a symmetric error model.
    Correlated or unknown-independence observations must not be fed as distinct
    likelihood terms. Clamp extreme probabilities for finite log odds.
    """
    from math import exp, log

    def bounded(value: float) -> float:
        if not isfinite(value) or not 0 <= value <= 1:
            raise ValueError("invalid probability")
        return min(1 - 1e-9, max(1e-9, value))

    p = bounded(prior)
    odds = log(p / (1 - p))
    for asserted, accuracy in observations:
        if type(asserted) is not bool:
            raise ValueError("binary assertion required")
        r = bounded(accuracy)
        odds += (1 if asserted else -1) * log(r / (1 - r))
    return 1 / (1 + exp(-max(-700, min(700, odds))))


class AdaptiveReasoningPolicy:
    """Experimental discounted Brier-loss expert mixture.

    All experts see identical evidence. Weights use only resolved outcomes
    supplied after prediction, with no access to unreleased labels or scenario
    names. The caller must enforce independent resolution and domain isolation.
    This evaluator is not wired into the live runtime or a production ledger.
    """

    def __init__(self, experts: tuple[str, ...], *, decay: float = .95, rate: float = 4.0):
        if not experts or len(set(experts)) != len(experts):
            raise ValueError("unique reasoning experts required")
        if not isfinite(decay) or not 0 < decay <= 1 or not isfinite(rate) or rate <= 0:
            raise ValueError("invalid policy parameters")
        self._losses = dict.fromkeys(experts, 0.0)
        self.decay = decay
        self.rate = rate
        self.resolved = 0

    def weights(self) -> dict[str, float]:
        from math import exp
        best = min(self._losses.values())
        weights = {name: exp(-self.rate * (loss - best)) for name, loss in self._losses.items()}
        total = sum(weights.values())
        return {name: value / total for name, value in weights.items()}

    def _validate(self, predictions: dict[str, float]) -> None:
        if predictions.keys() != self._losses.keys():
            raise ValueError("expert set must remain fixed within the experiment")
        if any(not isfinite(p) or not 0 <= p <= 1 for p in predictions.values()):
            raise ValueError("invalid expert probability")

    def predict(self, predictions: dict[str, float]) -> float:
        self._validate(predictions)
        weights = self.weights()
        if all(p == .5 for p in predictions.values()):
            return .5
        return min(1.0, max(0.0, sum(weights[name] * p for name, p in predictions.items())))

    def observe(self, predictions: dict[str, float], truth: bool) -> None:
        self._validate(predictions)
        if type(truth) is not bool:
            raise ValueError("verified binary outcome required")
        for name, p in predictions.items():
            self._losses[name] = self.decay * self._losses[name] + (p - int(truth)) ** 2
        self.resolved += 1


class ReasoningExperienceLedger:
    """Experimental replayable procedural learning with delayed resolutions.

    Predictions are immutable before outcome release. Replays use adjudication
    arrival order, not claimed observation dates. The injected verifier must
    authenticate the outcome and establish actual independence; ID checks
    alone cannot do that. No public write endpoint or live runtime binding.
    """
    forecast_type = "epistemic.strategy_forecast"
    resolution_type = "epistemic.strategy_resolved"
    version = "discounted_brier_v1"

    def __init__(self, event_store: Any, *, domain: str, experts: tuple[str, ...],
                 resolver: Callable[[str], IndependentResolution | None] | None = None,
                 allowed_verifiers: frozenset[str] = frozenset()) -> None:
        self.event_store = event_store
        self.domain = FactualSourceLearning._identifier(domain)
        self.experts = tuple(experts)
        AdaptiveReasoningPolicy(self.experts)
        self.resolver = resolver
        self.allowed_verifiers = allowed_verifiers

    def _key(self, claim_id: str, kind: str) -> UUID:
        claim_id = FactualSourceLearning._identifier(claim_id)
        return uuid5(NAMESPACE_URL, "brain:strategy:" + json.dumps(
            [self.version, self.domain, sorted(self.experts), claim_id, kind]))

    def _replay(self):
        policy = AdaptiveReasoningPolicy(self.experts)
        forecasts: dict[str, dict[str, Any]] = {}
        resolved: dict[str, dict[str, Any]] = {}
        for event in self.event_store.read_all():
            if event.event_type not in (self.forecast_type, self.resolution_type):
                continue
            row = event.payload
            if (row.get("domain") != self.domain or row.get("version") != self.version
                    or row.get("experts") != sorted(self.experts)):
                continue
            claim = row["claim_id"]
            kind = "forecast" if event.event_type == self.forecast_type else "resolution"
            if event.id != self._key(claim, kind) or event.aggregate_id != self._key(claim, "forecast"):
                raise ValueError("invalid strategy event identity")
            if kind == "forecast":
                if claim in forecasts and forecasts[claim] != row:
                    raise ValueError("conflicting strategy forecast")
                if claim not in forecasts:
                    policy._validate(row["predictions"])
                    forecasts[claim] = dict(row)
            else:
                if claim not in forecasts:
                    raise ValueError("resolution without prior forecast")
                if claim in resolved:
                    if resolved[claim] != row:
                        raise ValueError("conflicting strategy outcome")
                    continue
                policy.observe(forecasts[claim]["predictions"], row["truth"])
                resolved[claim] = dict(row)
        return policy, forecasts, resolved

    def forecast(self, claim_id: str, predictions: dict[str, float], *,
                 origins: tuple[str, ...] = (), evidence_refs: tuple[str, ...] = ()) -> float:
        policy, forecasts, _ = self._replay()
        policy._validate(predictions)
        for value in (*origins, *evidence_refs):
            FactualSourceLearning._identifier(value)
        identity = {"claim_id": claim_id, "domain": self.domain, "version": self.version,
                    "experts": sorted(self.experts), "predictions": dict(predictions),
                    "origins": sorted(set(origins)), "evidence_refs": sorted(set(evidence_refs))}
        existing = forecasts.get(claim_id)
        if existing is not None:
            if any(existing[k] != v for k, v in identity.items()):
                raise ValueError("immutable forecast conflict")
            return float(existing["probability"])
        row = {**identity, "probability": policy.predict(predictions),
               "weights": policy.weights(), "resolved_before": policy.resolved}
        key = self._key(claim_id, "forecast")
        self.event_store.append(BrainEvent(self.forecast_type, "strategy_experience",
                                          key, row, id=key))
        _, persisted, _ = self._replay()
        if persisted.get(claim_id) != row:
            raise ValueError("forecast not persisted or concurrent conflict")
        return float(row["probability"])

    def resolve(self, claim_id: str) -> bool:
        if self.resolver is None:
            raise PermissionError("independent strategy resolver not configured")
        _, forecasts, resolved = self._replay()
        if claim_id not in forecasts:
            raise ValueError("forecast must precede resolution")
        result = self.resolver(claim_id)
        if result is None:
            return False
        forecast = forecasts[claim_id]
        for value in (result.claim_id, result.verifier_key, result.origin_id, result.evidence_ref):
            FactualSourceLearning._identifier(value)
        if (result.claim_id != claim_id or type(result.truth) is not bool
                or result.verifier_key not in self.allowed_verifiers
                or result.origin_id in forecast["origins"]
                or result.evidence_ref in forecast["evidence_refs"]):
            raise ValueError("inadmissible strategy resolution")
        row = {"claim_id": claim_id, "domain": self.domain, "version": self.version,
               "experts": sorted(self.experts), "truth": result.truth,
               "verifier_key": result.verifier_key, "origin": result.origin_id,
               "evidence_ref": result.evidence_ref}
        if claim_id in resolved:
            if resolved[claim_id] != row:
                raise ValueError("conflicting strategy resolution")
            return False
        key = self._key(claim_id, "resolution")
        self.event_store.append(BrainEvent(self.resolution_type, "strategy_experience",
                                          self._key(claim_id, "forecast"), row, id=key))
        _, _, persisted = self._replay()
        if persisted.get(claim_id) != row:
            raise ValueError("resolution not persisted or concurrent conflict")
        return True

    def status(self) -> dict[str, Any]:
        policy, forecasts, resolved = self._replay()
        return {"forecast_count": len(forecasts), "resolved_count": len(resolved),
                "pending_count": len(forecasts) - len(resolved), "weights": policy.weights()}
