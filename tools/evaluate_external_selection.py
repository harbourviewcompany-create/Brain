"""Published integer knapsack evaluation, without training on reference answers.

Read only pinned public data files; do not redistribute the corpus or execute
external code. Reference values are loaded after candidate outputs are fixed.
Independent meet-in-the-middle verifies the published integer optimum.
"""
from __future__ import annotations

from bisect import bisect_right
import csv
import hashlib
import io
import json
from statistics import mean
from time import perf_counter
from urllib.request import urlopen

from brain.planning import (
    SelectionItem, SelectionProblem, solve_selection, budget_aware_selection_strategy,
)

BASE = "https://raw.githubusercontent.com/tweijie/knapsack-01-instances/a0f7a08c0b20b85541e35a280ff5a7cf69fce8bb/"
INSTANCES = {
    "f1_l-d_kp_10_269": "cc6a5de32e0a57e46525a2535544e0dec7eb4764",
    "f2_l-d_kp_20_878": "a55b9f2bf5f437fc153c3f0f2b9ac22f7b4a9dda",
    "f3_l-d_kp_4_20": "70e13b075b11ffd2384d705b4fd2f7cdbb7908a7",
    "f4_l-d_kp_4_11": "dfade71355a6d47dc1c4b615926f304f787a4d89",
    "f6_l-d_kp_10_60": "1d5daee26656de4de18f71f4d02e98dab253bd49",
    "f7_l-d_kp_7_50": "1e2102ccc3ff7cfb27e3c0aa87bc19bb41a41db4",
    "f8_l-d_kp_23_10000": "94b57c73f79820cc4dcdc9411ba07ada1e78bc3c",
    "f9_l-d_kp_5_80": "9363b5249ff4bba170858cab4437843d77f42379",
    "f10_l-d_kp_20_879": "9fc70b4ffdbb338cec69bc47156302c864c99a23",
}
BUDGETS = (100, 1000, 10000, 250000)


def fetch(path: str, expected: str) -> str:
    url = BASE + path
    with urlopen(url, timeout=25) as response:
        if response.geturl() != url:
            raise ValueError("unexpected source redirect")
        data = response.read(10001)
    if len(data) > 10000:
        raise ValueError("source exceeds bound")
    actual = hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()
    if actual != expected:
        raise ValueError("external benchmark hash mismatch")
    return data.decode("utf-8")


def parse_instance(raw: str) -> SelectionProblem:
    lines = raw.strip().splitlines()
    n, capacity = map(int, lines[0].split())
    if not 1 <= n <= 23 or not 0 <= capacity <= 10000 or len(lines) != n + 1:
        raise ValueError("unexpected instance bounds or trailing answer")
    items = []
    for index, line in enumerate(lines[1:]):
        reward, cost = map(int, line.split())
        items.append(SelectionItem(str(index), reward, cost))
    return SelectionProblem(tuple(items), "capacity", capacity)


def independent_optimum(problem: SelectionProblem) -> int:
    # Enumerate two halves independently, then join feasible pairs with a
    # sorted prefix maximum. Not the candidate capacity-DP algorithm.
    def half(items):
        states = [(0, 0)]
        for item in items:
            states += [(w + item.cost, v + item.reward) for w, v in states
                       if w + item.cost <= problem.capacity]
        return states
    cut = len(problem.items) // 2
    left = half(problem.items[:cut])
    right = sorted(half(problem.items[cut:]))
    weights, best = [], []
    for w, v in right:
        weights.append(w)
        best.append(max(best[-1] if best else 0, v))
    return max(v + best[bisect_right(weights, problem.capacity - w) - 1] for w, v in left)


def check_feasible(problem, result):
    if not result.complete:
        assert result.selected == () and result.reward == 0
        return
    items = {item.key: item for item in problem.items}
    assert len(set(result.selected)) == len(result.selected)
    chosen = [items[key] for key in result.selected]
    assert sum(i.cost for i in chosen) <= problem.capacity
    assert sum(i.reward for i in chosen) == result.reward


def evaluate(problems):
    outcomes = []
    for name, problem in problems.items():
        for budget in BUDGETS:
            for method in ("dynamic", "greedy", "budget_aware"):
                start = perf_counter()
                strategy = budget_aware_selection_strategy(problem, budget) if method == "budget_aware" else method
                result = solve_selection(problem, strategy, budget)
                duration = perf_counter() - start
                assert result.work <= budget
                check_feasible(problem, result)
                outcomes.append({"instance": name, "budget": budget, "method": method,
                                 "strategy": strategy, "reward": result.reward,
                                 "complete": result.complete, "work": result.work,
                                 "solver_seconds": duration})
    return outcomes


def main():
    problems = {name: parse_instance(fetch("low-dimensional/" + name, digest))
                for name, digest in INSTANCES.items()}
    outcomes = evaluate(problems)
    # No policy training or selection after seeing these labels.
    raw = fetch("optimum_values.csv", "cd704e900957b0bb2bfd85b7f641304a93bd5dd3")
    references = {r["Instance_Name"]: r["optimum"] for r in csv.DictReader(io.StringIO(raw))}
    for name, problem in problems.items():
        optimum = int(references[name])
        assert independent_optimum(problem) == optimum, "published reference disagreement"
    for row in outcomes:
        optimum = int(references[row["instance"]])
        assert row["reward"] <= optimum
        row["reference_optimum"] = optimum
        row["optimal"] = row["complete"] and row["reward"] == optimum
        row["relative_reward"] = row["reward"] / optimum if optimum else 1.0
    for budget in BUDGETS:
        records = [r for r in outcomes if r["budget"] == budget]
        metrics = {}
        for method in ("dynamic", "greedy", "budget_aware"):
            rows = [r for r in records if r["method"] == method]
            metrics[method] = {
                "optimal_success": mean(r["optimal"] for r in rows),
                "relative_reward": mean(r["relative_reward"] for r in rows),
                "complete_rate": mean(r["complete"] for r in rows),
                "mean_work": mean(r["work"] for r in rows),
                "total_solver_seconds": sum(r["solver_seconds"] for r in rows),
            }
        print("BRAIN_PUBLIC_SELECTION " + json.dumps({"budget": budget, "instances": len(problems),
              "metrics": metrics, "outcomes": records}, sort_keys=True), flush=True)


if __name__ == "__main__":
    main()
