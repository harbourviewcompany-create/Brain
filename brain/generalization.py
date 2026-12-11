from __future__ import annotations

from dataclasses import dataclass, field, replace
from uuid import NAMESPACE_URL, UUID, uuid5
from typing import Any, Callable
import json

from .events import BrainEvent

from .domain import Edge, RewireEvent
from .rewiring import RewiringEngine


def edge_similarity(a: Edge, b: Edge) -> float:
    """Structural similarity between two edges, in [0, 1].

    Deliberately not an embedding model -- there isn't one in this system,
    and faking one with hashed features would be less honest than a small,
    explainable, testable rule. Two edges are similar to the extent they
    share a relation type AND at least one endpoint (a genuinely related
    pathway, not an arbitrary one), scaled down when their confidence
    diverges a lot (an edge the Brain barely trusts is a poor analogy for
    one it's confident about, even if structurally adjacent).

    Returns 0.0 for a different relation type or no shared endpoint --
    there is no principled transfer across an unrelated pathway.
    """
    if a.id == b.id:
        return 1.0
    if a.relation != b.relation:
        return 0.0
    shared_endpoints = len({a.source, a.target} & {b.source, b.target})
    if shared_endpoints == 0:
        return 0.0
    structural = shared_endpoints / 2.0
    confidence_alignment = 1.0 - abs(a.confidence - b.confidence)
    return max(0.0, min(1.0, structural * confidence_alignment))


@dataclass(slots=True)
class GeneralizationResult:
    updated_edges: list[Edge] = field(default_factory=list)
    rewire_events: list[RewireEvent] = field(default_factory=list)
    edge_deltas: dict[str, float] = field(default_factory=dict)
    pruned_edge_ids: list[UUID] = field(default_factory=list)


class GeneralizationEngine:
    """Partial credit assignment to structurally similar-but-not-identical
    edges. Without this, learning a specific pathway (SourceX supports
    ClaimY) never touches a related-but-distinct one (SourceX supports
    ClaimZ) until that exact pathway has itself been directly tested --
    the point-update problem. A real brain doesn't need the identical
    situation to recur to be wary of similar ones.

    Bounded on every axis on purpose: similarity_threshold excludes weak
    analogies, max_neighbors caps blast radius, transfer_rate keeps any one
    propagation a fraction of the direct update, and RewiringEngine's own
    max_edge_delta still applies underneath all of it.
    """

    def __init__(
        self,
        *,
        transfer_rate: float = 0.35,
        similarity_threshold: float = 0.4,
        max_neighbors: int = 5,
    ) -> None:
        self.transfer_rate = transfer_rate
        self.similarity_threshold = similarity_threshold
        self.max_neighbors = max_neighbors

    def propagate(
        self,
        primary_edge: Edge,
        primary_delta: float,
        candidates: list[Edge],
        rewiring: RewiringEngine,
        evidence_id: UUID,
        *,
        exclude_ids: set[UUID] | None = None,
    ) -> GeneralizationResult:
        exclude = exclude_ids or set()
        if abs(primary_delta) < 1e-9:
            return GeneralizationResult()

        scored = []
        for candidate in candidates:
            if candidate.id == primary_edge.id or candidate.id in exclude:
                continue
            similarity = edge_similarity(primary_edge, candidate)
            if similarity >= self.similarity_threshold:
                scored.append((candidate, similarity))
        scored.sort(key=lambda pair: pair[1], reverse=True)
        scored = scored[: self.max_neighbors]

        result = GeneralizationResult()
        for candidate, similarity in scored:
            transferred = primary_delta * similarity * self.transfer_rate
            if abs(transferred) < 1e-6:
                continue
            previous = candidate.weight
            if transferred >= 0:
                new_edge, event = rewiring.reinforce(candidate, evidence_id, abs(transferred))
            else:
                new_edge, event = rewiring.weaken(candidate, abs(transferred))
            event = replace(
                event,
                reason=(
                    f"Generalized from a structurally similar pathway "
                    f"(similarity={similarity:.3f}, transferred={transferred:.4f})."
                ),
            )
            result.rewire_events.append(event)
            if new_edge is not None:
                result.updated_edges.append(new_edge)
                result.edge_deltas[str(candidate.id)] = new_edge.weight - previous
            else:
                result.pruned_edge_ids.append(candidate.id)
                result.edge_deltas[str(candidate.id)] = -previous
        return result


# A procedural-transfer candidate distinct from edge-weight reinforcement.
@dataclass(frozen=True, slots=True)
class ProblemStructure:
    objective: str
    constraint: str
    features: tuple[str, ...]

    def __post_init__(self):
        if not self.objective or not self.constraint or not self.features:
            raise ValueError("explicit problem contract and structural features required")


@dataclass(frozen=True, slots=True)
class StrategyExperience:
    domain: str
    problem_id: str
    structure: ProblemStructure
    strategy: str
    success: bool
    work: int
    budget: int
    verification_ref: str

    def __post_init__(self):
        if not all((self.domain, self.problem_id, self.strategy, self.verification_ref)):
            raise ValueError("verified experience provenance required")
        if type(self.success) is not bool or not 0 <= self.work <= self.budget or self.budget < 1:
            raise ValueError("invalid measured outcome")


class ProceduralTransfer:
    """Conservative, explainable transfer of independently evaluated trials.

    The training/evaluation boundary is owned by the caller. A verification
    reference identifies evidence, not authentication of an untrusted trial.
    No external actions or live policy promotion occur here.
    """
    def __init__(self, experiences: list[StrategyExperience], *, min_trials: int = 5):
        if min_trials < 1:
            raise ValueError("positive trial threshold required")
        self.min_trials = min_trials
        unique = {}
        for trial in experiences:
            key = (trial.domain, trial.problem_id, trial.strategy)
            if key in unique and unique[key] != trial:
                raise ValueError("conflicting procedural experience")
            unique[key] = trial
        self.experiences = list(unique.values())

    def choose(self, target: ProblemStructure, strategies: tuple[str, ...], *,
               fallback: str, budget: int, target_domain: str,
               structural: bool = True) -> str:
        if not strategies or fallback not in strategies or budget < 1:
            raise ValueError("invalid strategy contract")
        # Exact match on an abstract signature is deliberately conservative.
        # Different objectives, budget constraints and unseen signatures do
        # not inherit a successful procedure merely because labels resemble it.
        by_strategy = {name: [] for name in strategies}
        for trial in self.experiences:
            if (trial.domain == target_domain or trial.budget != budget
                    or trial.structure.objective != target.objective
                    or trial.structure.constraint != target.constraint
                    or (structural and trial.structure.features != target.features)):
                continue
            if trial.strategy in by_strategy:
                by_strategy[trial.strategy].append(trial)
        if any(len(trials) < self.min_trials for trials in by_strategy.values()):
            return fallback
        def rank(name):
            trials = by_strategy[name]
            # Failure costs one full budget; prefer success before work.
            successes = sum(t.success for t in trials)
            effort = sum(t.work if t.success else budget for t in trials)
            return (successes / len(trials), -effort / len(trials), name == fallback)
        return max(strategies, key=rank)


class VerifiedProcedureLedger:
    """Durable trial history using the existing event store.

    The trusted composition root supplies the verifier. No default verifier,
    no network execution, and no public mutation endpoint. A trial is a
    completed independent evaluation, not a predicted or asserted success.
    """
    event_type = "epistemic.procedure_trial_verified"

    def __init__(self, event_store: Any, *, verify: Callable[[StrategyExperience], bool] | None = None):
        self.event_store = event_store
        self.verify = verify

    @staticmethod
    def _identity(trial: StrategyExperience) -> UUID:
        return uuid5(NAMESPACE_URL, "brain:procedure:v1:" + json.dumps(
            [trial.domain, trial.problem_id, trial.strategy, trial.budget]))

    @staticmethod
    def _payload(trial: StrategyExperience) -> dict:
        return {"domain": trial.domain, "problem_id": trial.problem_id,
                "objective": trial.structure.objective, "constraint": trial.structure.constraint,
                "features": list(trial.structure.features), "strategy": trial.strategy,
                "success": trial.success, "work": trial.work, "budget": trial.budget,
                "verification_ref": trial.verification_ref}

    def experiences(self) -> list[StrategyExperience]:
        records = {}
        for event in self.event_store.read_all():
            if event.event_type != self.event_type:
                continue
            row = event.payload
            trial = StrategyExperience(row["domain"], row["problem_id"],
                ProblemStructure(row["objective"], row["constraint"], tuple(row["features"])),
                row["strategy"], row["success"], row["work"], row["budget"], row["verification_ref"])
            key = self._identity(trial)
            if event.id != key or event.aggregate_id != key:
                raise ValueError("invalid procedure event identity")
            if key in records and records[key] != trial:
                raise ValueError("conflicting verified procedure history")
            records[key] = trial
        return list(records.values())

    def record(self, trial: StrategyExperience) -> bool:
        if self.verify is None or self.verify(trial) is not True:
            raise PermissionError("independent procedure verification required")
        key = self._identity(trial)
        history = {self._identity(t): t for t in self.experiences()}
        if key in history:
            if history[key] != trial:
                raise ValueError("conflicting verified trial")
            return False
        self.event_store.append(BrainEvent(self.event_type, "procedure_trial", key,
                                           self._payload(trial), id=key))
        persisted = {self._identity(t): t for t in self.experiences()}
        if persisted.get(key) != trial:
            raise ValueError("trial not persisted or concurrent conflict")
        return True
