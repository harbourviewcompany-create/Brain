"""Bounded synthetic research policy comparison; no network or paid models."""
from __future__ import annotations

import json
from random import Random
from statistics import mean

import pytest

from brain.curiosity import ResearchOption, binary_information_gain, choose_research
from brain.learning import binary_posterior


def test_expected_information_gain_boundary():
    assert binary_information_gain(0.5, 0.5) == pytest.approx(0)
    assert binary_information_gain(0.5, 1.0) == pytest.approx(1)
    assert binary_information_gain(0.5, 0.9) > binary_information_gain(0.5, 0.65)
    assert binary_information_gain(0.5, 0.1) == pytest.approx(binary_information_gain(0.5, 0.9))
    assert binary_information_gain(1, 0.9) == pytest.approx(0)


def test_selector_preserves_authority_independence_and_budget():
    options = [
        ResearchOption("denied", "a", 1, 1, False, True),
        ResearchOption("correlated", "b", 1, 1, True, False),
        ResearchOption("copy", "seen", 1, 1, True, True),
        ResearchOption("expensive", "c", 1, 3, True, True),
        ResearchOption("uninformative", "d", 0.5, 1, True, True),
        ResearchOption("qualified", "e", 0.8, 1, True, True),
    ]
    selected = choose_research(0.5, options, seen_origins={"seen"}, budget=1)
    assert selected.source_key == "qualified"
    assert choose_research(0.5, options, seen_origins={"seen", "e"}, budget=1) is None


def experiment(seed):
    rng = Random(seed)
    outcomes = []
    options = [ResearchOption("basic", "b", 0.58, 1, True, True),
               ResearchOption("specialist", "s", 0.82, 1, True, True),
               ResearchOption("primary", "p", 0.94, 1, True, True)]
    for _ in range(600):
        truth = rng.random() < 0.5
        # All policies see same initial prior and available sources, and
        # consume exactly one observation. The environment samples hidden
        # observations; no policy sees unselected observations or truth.
        order = options[:]
        rng.shuffle(order)
        observations = {o.source_key: truth if rng.random() < o.accuracy else not truth for o in options}
        policies = {"first": order[0], "information_gain": choose_research(0.5, order, seen_origins=set(), budget=1),
                    "highest_accuracy": max(order, key=lambda o: o.accuracy)}
        outcomes.append((truth, {name: binary_posterior(0.5, [(observations[o.source_key], o.accuracy)])
                                  for name, o in policies.items()}))
    return {"seed": seed, "cases": len(outcomes), "queries_per_case": 1,
            "brier_loss": {name: mean((scores[name] - int(truth)) ** 2 for truth, scores in outcomes)
                           for name in outcomes[0][1]}}


def test_bounded_research_improves_information_acquisition():
    for seed in (4529, 9127, 18217):
        report = experiment(seed)
        print("BRAIN_RESEARCH_BENCHMARK " + json.dumps(report, sort_keys=True))
        loss = report["brier_loss"]
        assert loss["information_gain"] < loss["first"]
        # With equal costs and symmetric channels, the simple accuracy rule
        # is equivalent. Do not claim that a more complex policy beats it.
        assert loss["information_gain"] == loss["highest_accuracy"]
