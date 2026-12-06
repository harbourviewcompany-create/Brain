"""Fixed-seed synthetic truth-discovery experiment.

Ground truth is sampled before noisy observations. A copied observation
inherits the original error; it does not independently sample reality.
Control uses the unchanged source+claim heuristic (no origin metadata).
Candidate uses the same engine, evidence, order, reliability and resources
with declared origin identity. This measures one mechanism, not general AI.
"""
from __future__ import annotations

import json
from random import Random
from statistics import mean

from brain.beliefs import BeliefEngine
from brain.domain import Belief, Evidence

SEEDS = (1907, 8219, 17389)
CASES_PER_SEED = 400


def compare(seed: int, *, copied: bool) -> dict:
    rng = Random(seed)
    outcomes = []
    for index in range(CASES_PER_SEED):
        truth = rng.random() < 0.5
        observations = []
        for origin, reliability in enumerate((0.65, 0.85, 0.85)):
            signal = truth if rng.random() < reliability else not truth
            copies = rng.randint(4, 10) if copied and origin == 0 else 1
            for publisher in range(copies):
                observations.append((origin, reliability, signal, publisher))
        rng.shuffle(observations)
        probabilities = []
        for use_origin in (False, True):
            engine = BeliefEngine()
            belief = Belief(statement=f"binary claim {index}")
            for origin, reliability, signal, publisher in observations:
                evidence = Evidence(
                    claim=f"report {origin}/{publisher}",
                    source_id=f"publisher-{origin}-{publisher}",
                    reliability=reliability,
                    metadata={"evidence_origin_id": f"record-{origin}"} if use_origin else {},
                )
                belief = engine.apply_evidence(belief, evidence, signal)
            probabilities.append(belief.confidence)
        outcomes.append((truth, *probabilities))

    def metrics(column):
        error = mean((row[column] - int(row[0])) ** 2 for row in outcomes)
        # At a fixed 0.5 decision threshold, ties receive half credit.
        accuracy = mean(0.5 if row[column] == 0.5 else float((row[column] > 0.5) == row[0]) for row in outcomes)
        confident_wrong = mean(float((row[column] >= 0.8 and not row[0]) or
                                     (row[column] <= 0.2 and row[0])) for row in outcomes)
        return {"brier_loss": error, "decision_accuracy": accuracy,
                "confident_error_rate": confident_wrong}

    return {"seed": seed, "cases": len(outcomes), "copied": copied,
            "baseline": metrics(1), "candidate": metrics(2)}


def test_origin_aware_knowledge_improvement():
    reports = [compare(seed, copied=copied) for copied in (False, True) for seed in SEEDS]
    for row in reports:
        print("BRAIN_EVIDENCE_BENCHMARK " + json.dumps(row, sort_keys=True))
        if row["copied"]:
            assert row["candidate"]["brier_loss"] < row["baseline"]["brier_loss"]
            assert row["candidate"]["decision_accuracy"] > row["baseline"]["decision_accuracy"]
            assert row["candidate"]["confident_error_rate"] <= row["baseline"]["confident_error_rate"]
        else:
            assert row["candidate"] == row["baseline"]
