"""Bounded optimization lifecycle; independently checked synthetic tasks."""
from itertools import combinations
from random import Random
from statistics import mean
import json

import pytest

from brain.adapters.turso import TursoDatabase, TursoEventStore
from brain.generalization import VerifiedProcedureLedger, ProceduralTransfer
from brain.memory import InMemoryBrainStore
from brain.planning import (SelectionItem, SelectionProblem, selection_structure,
                            solve_selection, solve_verified_selection, budget_aware_selection_strategy)


def feasible(problem, subset):
    if problem.constraint == "capacity":
        return sum(x.cost for x in subset) <= problem.capacity
    return all(a.end <= b.start or b.end <= a.start for a, b in combinations(subset, 2))


def oracle(problem):
    # Exhaustive combinations, independent of DP and greedy implementation.
    return max(sum(x.reward for x in subset)
               for n in range(len(problem.items) + 1)
               for subset in combinations(problem.items, n) if feasible(problem, subset))


def verdict(problem, result):
    if not result.complete:
        return False
    by_key = {x.key: x for x in problem.items}
    assert len(set(result.selected)) == len(result.selected)
    subset = [by_key[k] for k in result.selected]
    assert feasible(problem, subset)
    assert result.reward == sum(x.reward for x in subset)
    return result.reward == oracle(problem)


def make_problem(rng, constraint, domain, i):
    n = rng.randint(5, 10)
    capacity = rng.randint(4, 12) if i % 2 == 0 else rng.randint(20, 45)
    items = []
    for j in range(n):
        start = rng.randint(0, 16) if i % 2 == 0 else 4 * j
        items.append(SelectionItem(f"{domain}/{i}/{j}", rng.randint(1, 25), rng.randint(1, 9),
                                   start, start + rng.randint(1, 4)))
    return SelectionProblem(tuple(items), constraint, capacity)


def test_verified_selection_lifecycle_survives_restart(tmp_path):
    path = str(tmp_path / "procedures.sqlite")
    p = SelectionProblem((SelectionItem("a", 8, 2), SelectionItem("b", 12, 3)), "capacity", 3)
    db = TursoDatabase(path)
    pending = []
    ledger = VerifiedProcedureLedger(TursoEventStore(db), verify=lambda t: t in pending)
    # The independent result verifier checks feasibility and optimality and
    # binds the trial's identity/work to the checked output.
    def run_verifier(problem, result):
        ok = verdict(problem, result)
        from brain.generalization import StrategyExperience
        pending.append(StrategyExperience("train", "one", selection_structure(problem), "dynamic",
                                           ok, result.work, 100, "oracle/one"))
        return ok
    result, trial = solve_verified_selection(p, domain="train", problem_id="one", budget=100,
        ledger=ledger, verify_result=run_verifier, verification_ref="oracle/one", strategy="dynamic")
    assert result.reward == 12 and trial.success
    assert not ledger.record(trial)
    db.close()
    db = TursoDatabase(path)
    restored = VerifiedProcedureLedger(TursoEventStore(db))
    assert restored.experiences() == [trial]
    with pytest.raises(PermissionError):
        restored.record(trial)
    db.close()


def test_selection_budget_and_independent_constraints():
    for constraint in ("capacity", "nonoverlap"):
        rng = Random(823)
        for i in range(20):
            p = make_problem(rng, constraint, "test", i)
            assert verdict(p, solve_selection(p, "dynamic", 1000))
            assert solve_selection(p, "dynamic", 1).complete is False
            greedy = solve_selection(p, "greedy", 1000)
            verdict(p, greedy)  # also independently checks feasible suboptimal outputs


def experiment(seed):
    rng = Random(seed)
    # The verifier owns a record of independently evaluated trials; the
    # selector never sees reference answers before solving.
    checked = set()
    ledger = VerifiedProcedureLedger(InMemoryBrainStore(), verify=lambda t: t in checked)
    budget = 100
    for constraint in ("capacity", "nonoverlap"):
        for i in range(40):
            p = make_problem(rng, constraint, "train", i)
            for strategy in ("dynamic", "greedy"):
                from brain.generalization import StrategyExperience
                result = solve_selection(p, strategy, budget)
                trial = StrategyExperience("train", f"{constraint}/{i}", selection_structure(p),
                     strategy, verdict(p, result), result.work, budget, f"oracle/{seed}/{constraint}/{i}")
                checked.add(trial)
                ledger.record(trial)
    # Frozen training history; no held-out outcomes are reused in selection.
    selector = ProceduralTransfer(ledger.experiences())
    report = {}
    for constraint in ("capacity", "nonoverlap"):
        rows = []
        for i in range(60):
            p = make_problem(rng, constraint, "target", i)
            selected = selector.choose(selection_structure(p), ("dynamic", "greedy"),
                       fallback="dynamic", budget=budget, target_domain="target")
            answers = {name: solve_selection(p, strategy, budget) for name, strategy in
                       (("dynamic", "dynamic"), ("greedy", "greedy"), ("transfer", selected),
                        ("budget_aware", budget_aware_selection_strategy(p, budget)))}
            optimal = oracle(p)
            rows.append({name: (verdict(p, answer), answer.reward / optimal if optimal else 1.0,
                                answer.work if answer.complete else budget)
                         for name, answer in answers.items()})
        report[constraint] = {name: {"optimal_success": mean(r[name][0] for r in rows),
                                      "relative_reward": mean(r[name][1] for r in rows),
                                      "penalized_work": mean(r[name][2] for r in rows)}
                              for name in rows[0]}
    return {"seed": seed, "budget": budget, "training_problems": 80,
            "target_problems": 120, "metrics": report}


def test_distinct_problem_class_benchmark():
    for seed in (28931, 51079, 81749):
        report = experiment(seed)
        print("BRAIN_SELECTION_BENCHMARK " + json.dumps(report, sort_keys=True))
        for rows in report["metrics"].values():
            assert all(0 <= r["optimal_success"] <= 1 and 0 <= r["relative_reward"] <= 1
                       and 0 <= r["penalized_work"] <= 100 for r in rows.values())


def test_budget_aware_selection_avoids_known_infeasible_exact_search():
    p = SelectionProblem((SelectionItem("a", 8, 2), SelectionItem("b", 12, 3)), "capacity", 100)
    assert budget_aware_selection_strategy(p, 100) == "greedy"
    assert budget_aware_selection_strategy(p, 202) == "dynamic"
    assert solve_selection(p, budget_aware_selection_strategy(p, 100), 100).complete
    schedule = SelectionProblem(p.items, "nonoverlap")
    assert budget_aware_selection_strategy(schedule, 2) == "dynamic"


def test_budget_aware_fresh_seed_comparison():
    # Fresh fixed seeds; a post-result comparison, not preregistered external validation.
    for seed in (35963, 64019, 92381):
        report = experiment(seed)
        print("BRAIN_BUDGET_AWARE_BENCHMARK " + json.dumps(report, sort_keys=True))
        for rows in report["metrics"].values():
            assert 0 <= rows["budget_aware"]["relative_reward"] <= 1
            assert 0 <= rows["budget_aware"]["penalized_work"] <= 100
