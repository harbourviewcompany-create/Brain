from __future__ import annotations

from dataclasses import dataclass, field
from uuid import UUID, uuid4


def _clamp01(value: float) -> float:
    return max(0.0, min(1.0, float(value)))


@dataclass(slots=True)
class CausalEdge:
    cause: str
    effect: str
    strength: float
    confidence: float
    evidence_refs: list[str]
    id: UUID = field(default_factory=uuid4)


@dataclass(slots=True)
class Intervention:
    variable: str
    value: float
    evidence_refs: list[str]


@dataclass(slots=True)
class PlanAction:
    description: str
    intervention: Intervention
    cost: float = 0.0
    risk: float = 0.0
    reversible: bool = True
    external: bool = False
    approval_required: bool = False
    id: UUID = field(default_factory=uuid4)


@dataclass(slots=True)
class PlanCandidate:
    actions: list[PlanAction]
    target_variable: str
    target_value: float
    evidence_refs: list[str]
    id: UUID = field(default_factory=uuid4)


@dataclass(slots=True)
class CounterfactualResult:
    plan_id: UUID
    predicted_state: dict[str, float]
    target_value: float
    utility: float
    uncertainty: float
    requires_approval: bool
    evidence_refs: list[str]


class CausalGraph:
    def __init__(self) -> None:
        self.edges: list[CausalEdge] = []

    def add_edge(self, edge: CausalEdge) -> None:
        if not edge.evidence_refs:
            raise ValueError("causal edge requires evidence")
        edge.strength = max(-1.0, min(1.0, float(edge.strength)))
        edge.confidence = _clamp01(edge.confidence)
        self.edges.append(edge)

    def downstream(self, variable: str) -> list[CausalEdge]:
        return [edge for edge in self.edges if edge.cause == variable]


class CounterfactualPlanner:
    """Deterministic intervention simulator with explicit uncertainty and approval gates."""

    def __init__(self, graph: CausalGraph) -> None:
        self.graph = graph

    def simulate(
        self,
        plan: PlanCandidate,
        baseline: dict[str, float],
        *,
        max_depth: int = 4,
    ) -> CounterfactualResult:
        if not plan.evidence_refs:
            raise ValueError("planning requires source evidence")
        state = {key: float(value) for key, value in baseline.items()}
        used_evidence = set(plan.evidence_refs)
        uncertainties: list[float] = []
        requires_approval = False

        frontier: list[tuple[str, float, int]] = []
        for action in plan.actions:
            if action.external and (action.approval_required or not action.reversible):
                requires_approval = True
            if not action.intervention.evidence_refs:
                raise ValueError("intervention requires evidence")
            used_evidence.update(action.intervention.evidence_refs)
            state[action.intervention.variable] = action.intervention.value
            frontier.append((action.intervention.variable, action.intervention.value, 0))

        seen: set[tuple[str, int]] = set()
        while frontier:
            variable, delta, depth = frontier.pop(0)
            if depth >= max_depth or (variable, depth) in seen:
                continue
            seen.add((variable, depth))
            for edge in self.graph.downstream(variable):
                used_evidence.update(edge.evidence_refs)
                effect_delta = delta * edge.strength * edge.confidence
                state[edge.effect] = state.get(edge.effect, 0.0) + effect_delta
                uncertainties.append(1.0 - edge.confidence)
                frontier.append((edge.effect, effect_delta, depth + 1))

        target = state.get(plan.target_variable, 0.0)
        gross_utility = 1.0 - min(1.0, abs(plan.target_value - target))
        cost_penalty = sum(max(0.0, action.cost) for action in plan.actions)
        risk_penalty = sum(_clamp01(action.risk) for action in plan.actions) / max(1, len(plan.actions))
        utility = gross_utility - min(1.0, cost_penalty) * 0.2 - risk_penalty * 0.3
        uncertainty = sum(uncertainties) / len(uncertainties) if uncertainties else 0.0
        return CounterfactualResult(
            plan_id=plan.id,
            predicted_state=state,
            target_value=target,
            utility=utility,
            uncertainty=_clamp01(uncertainty),
            requires_approval=requires_approval,
            evidence_refs=sorted(used_evidence),
        )

    def rank(self, results: list[CounterfactualResult]) -> list[CounterfactualResult]:
        return sorted(
            results,
            key=lambda item: (item.utility - item.uncertainty * 0.25, not item.requires_approval),
            reverse=True,
        )


@dataclass(frozen=True, slots=True)
class RouteProblem:
    """Finite positive-integer weighted directed graph with explicit endpoints."""
    adjacency: dict[str, tuple[tuple[str, int], ...]]
    start: str
    goal: str

    def __post_init__(self):
        if self.start not in self.adjacency or self.goal not in self.adjacency:
            raise ValueError("unknown route endpoint")
        for edges in self.adjacency.values():
            for target, cost in edges:
                if target not in self.adjacency or type(cost) is not int or cost <= 0:
                    raise ValueError("positive integer edge costs required")


@dataclass(frozen=True, slots=True)
class RouteResult:
    cost: int | None
    path: tuple[str, ...]
    scans: int


def route_structure(problem: RouteProblem):
    """Observable structural descriptors, independent of names or outcomes."""
    from .generalization import ProblemStructure

    incoming = {node: 0 for node in problem.adjacency}
    for edges in problem.adjacency.values():
        for dest, _ in edges:
            incoming[dest] += 1
    out = len(problem.adjacency[problem.start])
    inc = incoming[problem.goal]
    imbalance = "out-heavy" if out > 2 * inc else "in-heavy" if inc > 2 * out else "balanced"
    weighted = "uniform" if len({w for edges in problem.adjacency.values() for _, w in edges}) <= 1 else "weighted"
    return ProblemStructure("minimum_path_cost", "positive_directed_edge_scan_budget",
                            (weighted, imbalance))


def solve_route(problem: RouteProblem, strategy: str, budget: int) -> RouteResult:
    """Exact forward/reverse Dijkstra; bounded edge inspection, no partial claim.

    Reverse adjacency construction is not charged to individual search scans;
    it is performed separately by this implementation. The evaluator reports
    separate one-shot edge-read accounting. Search scans alone are not wall
    clock or total resource cost. Return a path only when finalized.
    """
    from heapq import heappop, heappush

    if strategy not in ("forward", "reverse") or budget < 1:
        raise ValueError("invalid route strategy or budget")
    graph = problem.adjacency
    start, goal = problem.start, problem.goal
    if strategy == "reverse":
        reverse = {node: [] for node in graph}
        for source, edges in graph.items():
            for target, cost in edges:
                reverse[target].append((source, cost))
        graph = reverse
        start, goal = goal, start
    distance = {start: 0}
    previous = {}
    queue = [(0, start)]
    scans = 0
    while queue:
        cost, node = heappop(queue)
        if cost != distance[node]:
            continue
        if node == goal:
            path = [node]
            while path[-1] != start:
                path.append(previous[path[-1]])
            if strategy == "forward":
                path.reverse()
            return RouteResult(cost, tuple(path), scans)
        for neighbor, weight in graph[node]:
            if scans == budget:
                return RouteResult(None, (), scans)
            scans += 1
            proposed = cost + weight
            if proposed < distance.get(neighbor, float("inf")):
                distance[neighbor] = proposed
                previous[neighbor] = node
                heappush(queue, (proposed, neighbor))
    return RouteResult(None, (), scans)


@dataclass(frozen=True, slots=True)
class SelectionItem:
    key: str
    reward: int
    cost: int = 1
    start: int = 0
    end: int = 1

    def __post_init__(self):
        if (not self.key or type(self.reward) is not int or self.reward < 0
                or type(self.cost) is not int or self.cost < 1
                or type(self.start) is not int or type(self.end) is not int or self.end <= self.start):
            raise ValueError("invalid selection item")


@dataclass(frozen=True, slots=True)
class SelectionProblem:
    """Two explicit finite optimization contracts; no implicit text equivalence."""
    items: tuple[SelectionItem, ...]
    constraint: str
    capacity: int = 0

    def __post_init__(self):
        if self.constraint not in ("capacity", "nonoverlap"):
            raise ValueError("unsupported constraint")
        if len({item.key for item in self.items}) != len(self.items):
            raise ValueError("duplicate item identity")
        if self.constraint == "capacity" and (type(self.capacity) is not int or self.capacity < 0):
            raise ValueError("nonnegative integer capacity required")


@dataclass(frozen=True, slots=True)
class SelectionResult:
    selected: tuple[str, ...]
    reward: int
    work: int
    complete: bool


def selection_structure(problem: SelectionProblem):
    from .generalization import ProblemStructure
    if problem.constraint == "capacity":
        # Observable bound on DP table size, not an outcome label.
        density = "small_capacity" if problem.capacity <= len(problem.items) * 2 else "large_capacity"
    else:
        density = "many_overlaps" if any(
            a.start < b.end and b.start < a.end
            for i, a in enumerate(problem.items) for b in problem.items[i + 1:]
        ) else "disjoint"
    return ProblemStructure("maximum_reward", problem.constraint + "_selection", (density,))


def solve_selection(problem: SelectionProblem, strategy: str, budget: int) -> SelectionResult:
    """Bounded exact DP or simple feasible greedy; no implicit optimality claim.

    Work counts DP transitions or greedy candidate checks. Sorting, structural
    feature extraction, history replay and independent verification are separate
    overhead, not included in this counter. Incomplete exact search returns no
    asserted solution. Bounds apply to search, not process wall time.
    """
    from bisect import bisect_right

    if strategy not in ("dynamic", "greedy") or budget < 1:
        raise ValueError("invalid selection strategy or budget")
    items = problem.items
    if not items:
        return SelectionResult((), 0, 0, True)
    if strategy == "greedy":
        if problem.constraint == "capacity":
            order = sorted(items, key=lambda x: (-x.reward / x.cost, x.key))
        else:
            order = sorted(items, key=lambda x: (x.end, -x.reward, x.key))
        chosen = []
        work = used = 0
        last_end = None
        for item in order:
            if work == budget:
                return SelectionResult((), 0, work, False)
            work += 1
            if problem.constraint == "capacity":
                if used + item.cost > problem.capacity:
                    continue
                used += item.cost
            elif last_end is not None and item.start < last_end:
                continue
            last_end = item.end
            chosen.append(item)
        return SelectionResult(tuple(i.key for i in chosen), sum(i.reward for i in chosen), work, True)
    if problem.constraint == "capacity":
        # Refuse an oversized table before allocating it. Work is the number
        # of state transitions, and the budget bounds both table and search.
        if len(items) * (problem.capacity + 1) > budget:
            return SelectionResult((), 0, 0, False)
        table = [(0, ()) for _ in range(problem.capacity + 1)]
        work = 0
        for item in items:
            for cap in range(problem.capacity, -1, -1):
                work += 1
                if cap >= item.cost:
                    reward, chosen = table[cap - item.cost]
                    if reward + item.reward > table[cap][0]:
                        table[cap] = (reward + item.reward, chosen + (item.key,))
        reward, keys = table[-1]
        return SelectionResult(keys, reward, work, True)
    if len(items) > budget:
        return SelectionResult((), 0, 0, False)
    order = sorted(items, key=lambda x: (x.end, x.start, x.key))
    ends = [item.end for item in order]
    table = [(0, ())]
    for index, item in enumerate(order):
        prior = bisect_right(ends, item.start, 0, index)
        value, keys = table[prior]
        candidate = (value + item.reward, keys + (item.key,))
        table.append(candidate if candidate[0] > table[-1][0] else table[-1])
    return SelectionResult(table[-1][1], table[-1][0], len(items), True)


def budget_aware_selection_strategy(problem: SelectionProblem, budget: int) -> str:
    """Simple baseline using the exact solver's observable work bound.

    Prefer the exact method only when its known transition bound fits.
    Otherwise choose the feasible approximate method; independent verification
    still determines optimality. This is not an empirical claim of general
    policy superiority or an end-to-end computational budget.
    """
    if type(budget) is not int or budget < 1:
        raise ValueError("positive integer budget required")
    required = len(problem.items)
    if problem.constraint == "capacity":
        required *= problem.capacity + 1
    return "dynamic" if required <= budget else "greedy"


def solve_verified_selection(problem: SelectionProblem, *, domain: str, problem_id: str,
                             budget: int, ledger, verify_result, verification_ref: str,
                             strategy: str | None = None, experimental_transfer: bool = False):
    """One isolated represent -> recall -> solve -> verify -> learn lifecycle.

    verify_result is independently supplied, returns True iff the completed
    solution is feasible and optimal. No training label reaches selection.
    A rejected or incomplete solution is retained as unsuccessful experience.
    No authority for real-world action, or automatic live runtime integration.
    """
    from .generalization import ProceduralTransfer, StrategyExperience
    structure = selection_structure(problem)
    baseline = budget_aware_selection_strategy(problem, budget)
    chosen = strategy or baseline
    if strategy is None and experimental_transfer:
        chosen = ProceduralTransfer(ledger.experiences()).choose(
            structure, ("dynamic", "greedy"), fallback=baseline, budget=budget, target_domain=domain)
    result = solve_selection(problem, chosen, budget)
    verified = verify_result(problem, result)
    if type(verified) is not bool:
        raise ValueError("independent verification must return a binary verdict")
    if verified and not result.complete:
        raise ValueError("incomplete solution cannot be verified as optimal")
    trial = StrategyExperience(domain, problem_id, structure, chosen, verified,
                               result.work, budget, verification_ref)
    ledger.record(trial)
    return result, trial
