"""Actual bounded path-solving transfer; no language-model or live service calls.

Training graphs and target graphs are generated independently, with entirely
different node names. Domain labels are not features. The target generator
uses novel sizes and costs. Bellman-Ford and explicit path verification are
separate from either candidate solver. This tests structural graph transfer,
not unrestricted semantic analogy.
"""
from __future__ import annotations

import json
from random import Random
from statistics import mean

from brain.generalization import ProblemStructure, ProceduralTransfer, StrategyExperience
from brain.planning import RouteProblem, RouteResult, route_structure, solve_route

STRATEGIES = ("forward", "reverse")
BUDGET = 90


def make_graph(rng, domain, index, family, target=False):
    # Common backbone, independently randomized cost and size; irrelevant
    # branches may make one orientation more expensive. No optimal path is
    # supplied to the learner. Unseen node names prevent lexical reuse.
    width = rng.randint(25, 45) if target else rng.randint(14, 34)
    length = rng.randint(7, 12) if target else rng.randint(5, 10)
    prefix = f"{domain}/{index}/"
    backbone = [prefix + f"p{i}" for i in range(length)]
    graph = {node: [] for node in backbone}
    for a, b in zip(backbone, backbone[1:]):
        graph[a].append((b, rng.randint(2, 6)))
    for i in range(width):
        dead = prefix + f"x{i}"
        graph[dead] = []
        a = backbone[rng.randrange(max(1, length // 3))]
        b = backbone[rng.randrange(length // 2, length)]
        if family in ("out", "both"):
            graph[a].append((dead, rng.randint(1, 3)))
        if family in ("in", "both"):
            graph[dead].append((b, rng.randint(1, 3)))
        # Some branches create genuine alternative routes.
        if i % 7 == 0 and family == "out":
            graph[dead].append((b, rng.randint(5, 15)))
        if i % 7 == 0 and family == "in":
            graph[a].append((dead, rng.randint(5, 15)))
    # Randomize insertion order independently of labels.
    for edges in graph.values():
        rng.shuffle(edges)
    return RouteProblem({k: tuple(v) for k, v in graph.items()}, backbone[0], backbone[-1])


def oracle(problem):
    # Independent relaxation algorithm, never used for strategy selection.
    dist = {n: float("inf") for n in problem.adjacency}
    dist[problem.start] = 0
    for _ in range(len(dist) - 1):
        changed = False
        for a, edges in problem.adjacency.items():
            for b, w in edges:
                if dist[a] + w < dist[b]:
                    dist[b] = dist[a] + w
                    changed = True
        if not changed:
            break
    return dist[problem.goal]


def verified(problem, result: RouteResult, expected):
    if result.cost is None:
        assert result.path == ()
        return False
    assert result.path[0] == problem.start and result.path[-1] == problem.goal
    cost = sum(min(w for n, w in problem.adjacency[a] if n == b)
               for a, b in zip(result.path, result.path[1:]))
    assert result.cost == cost == expected
    return True


def experiment(seed, budget=BUDGET):
    rng = Random(seed)
    training = []
    for i in range(150):
        problem = make_graph(rng, "warehouse", i, ("out", "in", "both")[i % 3])
        structure = route_structure(problem)
        expected = oracle(problem)
        for strategy in STRATEGIES:
            result = solve_route(problem, strategy, budget)
            success = verified(problem, result, expected)
            training.append(StrategyExperience("warehouse", str(i), structure, strategy,
                                               success, result.scans, budget, f"oracle/{seed}/{i}"))
    learner = ProceduralTransfer(training)
    scores = {}
    for domain in ("transit", "dependency_routing"):
        rows = []
        for i in range(120):
            problem = make_graph(rng, domain, i, ("out", "in", "both")[i % 3], target=True)
            structure = route_structure(problem)
            expected = oracle(problem)
            # A strong simple rule uses the same observable endpoint degrees.
            heuristic = "reverse" if structure.features[1] == "out-heavy" else "forward"
            selected = {
                "forward": "forward", "reverse": "reverse",
                "random": rng.choice(STRATEGIES), "heuristic": heuristic,
                "global_transfer": learner.choose(structure, STRATEGIES, fallback="forward",
                    budget=budget, target_domain=domain, structural=False),
                "structural_transfer": learner.choose(structure, STRATEGIES, fallback="forward",
                    budget=budget, target_domain=domain),
            }
            results = {}
            for method, strategy in selected.items():
                result = solve_route(problem, strategy, budget)
                success = verified(problem, result, expected)
                # Count explicit edge traversals for one-shot preprocessing.
                # route_structure performs two full edge passes; reverse
                # adjacency performs one. Does not count heap operations,
                # validation, training or policy lookup overhead.
                edges = sum(len(v) for v in problem.adjacency.values())
                preprocess = edges * (int(strategy == "reverse")
                                      + 2 * int(method in ("heuristic", "structural_transfer")))
                results[method] = (success, result.scans if success else budget,
                                   result.scans + preprocess)
            rows.append(results)
        scores[domain] = {name: {"success": mean(row[name][0] for row in rows),
                                 "penalized_scans": mean(row[name][1] for row in rows),
                                 "one_shot_edge_reads": mean(row[name][2] for row in rows)}
                          for name in rows[0]}
    return {"seed": seed, "training_problems": 150, "evaluation_problems": 240,
            "search_budget": budget, "metrics": scores}


def test_transfer_actual_problem_solving():
    for seed in (9137, 18139, 27961):
        report = experiment(seed)
        print("BRAIN_TRANSFER_BENCHMARK " + json.dumps(report, sort_keys=True))
        # Exploratory comparison: report losses as well as gains; do not
        # predetermine which selector wins or weaken the oracle check.
        for scores in report["metrics"].values():
            assert all(0 <= row["success"] <= 1 and 0 <= row["penalized_scans"] <= BUDGET
                       for row in scores.values())


def test_transfer_refuses_unrelated_objectives_and_unseen_structures():
    known = ProblemStructure("minimum_path_cost", "positive_directed_edge_scan_budget", ("weighted", "out-heavy"))
    trials = [StrategyExperience("a", str(i), known, method, method == "reverse", 3, 10, f"oracle/{i}")
              for i in range(6) for method in STRATEGIES]
    learner = ProceduralTransfer(trials)
    assert learner.choose(known, STRATEGIES, fallback="forward", budget=10, target_domain="b") == "reverse"
    for target in (ProblemStructure("maximum_flow", known.constraint, known.features),
                   ProblemStructure(known.objective, "negative_costs", known.features),
                   ProblemStructure(known.objective, known.constraint, ("uniform", "balanced"))):
        assert learner.choose(target, STRATEGIES, fallback="forward", budget=10, target_domain="b") == "forward"
    assert learner.choose(known, STRATEGIES, fallback="forward", budget=10, target_domain="a") == "forward"
    assert learner.choose(known, STRATEGIES, fallback="forward", budget=9, target_domain="b") == "forward"


def test_route_solver_budget_and_oracle():
    graph = RouteProblem({"s": (("a", 1), ("t", 8)), "a": (("t", 2),), "t": ()}, "s", "t")
    for name in STRATEGIES:
        assert verified(graph, solve_route(graph, name, 10), oracle(graph))
        assert solve_route(graph, name, 1).cost is None


def test_transfer_under_tight_budgets():
    # New graph draws, fixed seeds; multiple budgets reuse each draw and are
    # not distinct datasets. Post-result stress test, not independent preregistration.
    for budget in (20, 40, 60, 90):
        for seed in (31991, 42017, 77123):
            report = experiment(seed, budget)
            print("BRAIN_TRANSFER_STRESS " + json.dumps(report, sort_keys=True))
            for scores in report["metrics"].values():
                assert all(0 <= row["success"] <= 1 and 0 <= row["penalized_scans"] <= budget
                           and row["one_shot_edge_reads"] >= 0 for row in scores.values())
