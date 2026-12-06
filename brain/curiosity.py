from __future__ import annotations

from dataclasses import dataclass, field
from enum import StrEnum
from math import isfinite, log2
from uuid import UUID, uuid4


def _clamp(value: float) -> float:
    return max(0.0, min(1.0, float(value)))


class CuriosityState(StrEnum):
    GENERATED = "generated"
    PRIORITIZED = "prioritized"
    INVESTIGATING = "investigating"
    ANSWERED = "answered"
    UNRESOLVED = "unresolved"
    CONVERTED_TO_HYPOTHESIS = "converted_to_hypothesis"
    ARCHIVED = "archived"


@dataclass(slots=True)
class CuriosityTask:
    question: str
    expected_uncertainty_reduction: float
    expected_value: float
    research_cost: float
    id: UUID = field(default_factory=uuid4)
    trigger_type: str = "unknown"
    trigger_refs: list[str] = field(default_factory=list)
    falsification_condition: str | None = None
    state: CuriosityState = CuriosityState.GENERATED

    @property
    def priority(self) -> float:
        return _clamp((self.expected_uncertainty_reduction * self.expected_value) - self.research_cost)


class CuriosityEngine:
    def __init__(self) -> None:
        self.tasks: list[CuriosityTask] = []

    def from_unknown(self, unknown: str, value: float = 0.5) -> CuriosityTask:
        task = CuriosityTask(
            question=f"Resolve: {unknown}",
            expected_uncertainty_reduction=0.7,
            expected_value=value,
            research_cost=0.15,
            trigger_type="unknown",
            falsification_condition=f"No actionable evidence resolves {unknown}",
            state=CuriosityState.PRIORITIZED,
        )
        self.tasks.append(task)
        return task

    def generate(
        self,
        trigger_type: str,
        trigger_refs: list[str],
        question: str,
        *,
        expected_value: float = 0.5,
        uncertainty: float = 0.7,
        cost: float = 0.15,
        falsification_condition: str | None = None,
    ) -> CuriosityTask:
        task = CuriosityTask(
            question=question,
            expected_uncertainty_reduction=_clamp(uncertainty),
            expected_value=_clamp(expected_value),
            research_cost=_clamp(cost),
            trigger_type=trigger_type,
            trigger_refs=list(trigger_refs),
            falsification_condition=falsification_condition or "Contradictory source found or no evidence after bounded search",
            state=CuriosityState.PRIORITIZED if expected_value * uncertainty > cost else CuriosityState.GENERATED,
        )
        self.tasks.append(task)
        return task


@dataclass(frozen=True, slots=True)
class ResearchOption:
    """An authorized candidate observation, with an estimated information model."""
    source_key: str
    origin_id: str
    accuracy: float
    cost: float
    authorized: bool = False
    independent: bool = False


def binary_information_gain(prior: float, accuracy: float) -> float:
    """Expected entropy reduction in bits under a symmetric binary channel.

    I(T; R) = H(R) - H(R | T). No observation is performed here.
    """
    if any(not isfinite(x) or not 0 <= x <= 1 for x in (prior, accuracy)):
        raise ValueError("invalid research probability")

    def entropy(p: float) -> float:
        if p in (0, 1):
            return 0.0
        return -p * log2(p) - (1 - p) * log2(1 - p)

    predicted_positive = prior * accuracy + (1 - prior) * (1 - accuracy)
    return max(0.0, entropy(predicted_positive) - entropy(accuracy))


def choose_research(
    prior: float, options: list[ResearchOption], *,
    seen_origins: set[str], budget: float, value: float = 1.0,
) -> ResearchOption | None:
    """Candidate curiosity policy: maximize value of information per cost.

    Authority and origin independence must be established outside this
    selector. Unknown dependency, repeat origin and unauthorized access are
    ineligible. This is a selection policy, not a network execution grant.
    """
    if not isfinite(prior) or not 0 <= prior <= 1:
        raise ValueError("invalid prior")
    if any(not isfinite(x) or x < 0 for x in (budget, value)):
        raise ValueError("invalid research budget")
    candidates: list[tuple[float, str, ResearchOption]] = []
    for option in options:
        if not option.authorized or not option.independent or not option.origin_id.strip():
            continue
        if option.origin_id in seen_origins:
            continue
        if not isfinite(option.cost) or option.cost <= 0 or option.cost > budget:
            continue
        gain = binary_information_gain(prior, option.accuracy)
        if gain > 0 and value > 0:
            candidates.append((value * gain / option.cost, option.source_key, option))
    if not candidates:
        return None
    return sorted(candidates, key=lambda x: (-x[0], x[1], x[2].origin_id))[0][2]
