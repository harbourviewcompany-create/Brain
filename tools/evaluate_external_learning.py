"""Offline evaluation using published real human annotations and separate reference labels.

Downloads six pinned public data blobs only, verifies Git blob hashes, writes no
production data and retains no raw corpus in this repository. Drift and missing
reports are controlled perturbations, not claims about historical annotator behavior.
"""
from __future__ import annotations

import csv
import hashlib
import io
import json
import re
from collections import defaultdict
from math import log
from random import Random
from statistics import mean
from urllib.request import urlopen

from brain.learning import (AdaptiveReasoningPolicy, FactualAssertion, FactualSourceLearning, IndependentResolution, ReasoningExperienceLedger,
                            binary_posterior, conditional_binary_posterior)
from brain.memory import InMemoryBrainStore

BIRD = "https://raw.githubusercontent.com/welinder/cubam/fe5ba700f1adbb489c69af311558d64370d73d36/demo/bluebirds/"
CAUSE = "https://raw.githubusercontent.com/ChanningZhangLGB/matcha/c85f5e82da9ce506eb2112de57c3d8d1b967d6c1/eval/data/"
SOURCES = {
    "bird_gold": (BIRD + "gt.yaml", "6791189f35bf9823b4fffaf4b656817ecb1a7048"),
    "bird_votes": (BIRD + "labels.yaml", "b4db48e832797ff151ded434d970f7bd9d3130c2"),
    "cause_gold": (CAUSE + "crowdtruth_cause_gold.csv", "5b31826ee5e7e1c334d12211abbe546de713dcef"),
    "cause_votes": (CAUSE + "crowdtruth_cause_crowd.csv", "464efafebd7db59e6ae8b53fa5627d5014430666"),
    "sentiment_gold": (CAUSE + "sentiment_gold.csv", "d8f2d0e5838530692317c3e71cb756711b9a6ac0"),
    "sentiment_votes": (CAUSE + "sentiment_crowd.csv", "723cd55ebf1177ba57494a38b8ec16fb69cd9a24"),
}


def fetch(name):
    url, expected = SOURCES[name]
    with urlopen(url, timeout=25) as response:
        if response.geturl() != url:
            raise ValueError("unexpected external data redirect")
        data = response.read(1_000_001)
    if len(data) > 1_000_000:
        raise ValueError("external data size limit")
    actual = hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()
    if actual != expected:
        raise ValueError(f"source integrity mismatch: {name}")
    return data.decode("utf-8")


def binary(value):
    if value in {"true", "yes", "pos"}:
        return True
    if value in {"false", "no", "neg"}:
        return False
    raise ValueError(f"unexpected binary label: {value}")


def bird_rows(gold_text, vote_text):
    gold = {item: binary(label) for item, label in re.findall(r"(\d+):\s*(true|false)", gold_text)}
    votes = defaultdict(dict)
    for worker, block in re.findall(r"(\d+):\s*\{([^{}]*)\}", vote_text, re.S):
        for item, label in re.findall(r"(\d+):\s*(true|false)", block):
            if worker in votes[item]:
                raise ValueError("duplicate bird vote")
            votes[item][worker] = binary(label)
    return gold, votes


def cause_rows(gold_text, vote_text):
    gold = {}
    for row in csv.DictReader(io.StringIO(gold_text)):
        if row["task"] in gold:
            raise ValueError("duplicate reference label")
        gold[row["task"]] = binary(row["true_label"])
    votes = defaultdict(dict)
    for row in csv.DictReader(io.StringIO(vote_text)):
        item, worker = row["task"], row["worker"]
        label = binary(row["label"])
        if worker in votes[item] and votes[item][worker] != label:
            raise ValueError("conflicting repeated vote")
        votes[item][worker] = label
    return gold, votes


def learner_for(domain, gold_ref):
    released = {}
    def resolver(a):
        if a.claim_id not in released:
            return None
        return IndependentResolution(a.claim_id, released[a.claim_id], "published_reference",
                                     f"gold/{domain}/{a.claim_id}", f"{gold_ref}#{a.claim_id}")
    learner = FactualSourceLearning(InMemoryBrainStore(), resolver=resolver,
                                   allowed_verifiers=frozenset({"published_reference"}))
    return learner, released


def record(learner, released, domain, item, reports, truth, vote_ref):
    released[item] = truth
    for worker, answer in reports:
        learner.record(FactualAssertion(item, domain, f"{domain}/{worker}",
                         f"vote/{domain}/{worker}/{item}", f"{vote_ref}#{worker}/{item}", answer))


def metrics(rows):
    def bounded(p):
        return max(1e-9, min(1 - 1e-9, p))
    return {
        "accuracy": mean(0.5 if p == 0.5 else float((p > 0.5) == y) for y, p in rows),
        "brier": mean((p - y) ** 2 for y, p in rows),
        "log_loss": mean(-log(bounded(p) if y else 1 - bounded(p)) for y, p in rows),
        "confident_error": mean(float((p >= .9 and not y) or (p <= .1 and y)) for y, p in rows),
        "abstention": mean(float(p == .5) for _, p in rows),
    }


def score(reports, domain, frozen, cumulative, recent):
    # Shared image/text may induce conditional dependence. The tempered arm
    # predeclares a cap of four effective independent terms. No test tuning.
    n = len(reports)
    if not n:
        return dict.fromkeys(("majority", "frozen", "retrieval", "cumulative", "recent", "tempered_recent"), .5)
    def probs(profile):
        return [(label, profile.get(f"{domain}/{worker}", .5)) for worker, label in reports]
    r = probs(recent)
    temper = min(1, 4 / n)
    def softened(p):
        from math import exp
        p = max(1e-9, min(1 - 1e-9, p))
        return 1 / (1 + exp(-temper * log(p / (1 - p))))
    return {
        "majority": (1 + sum(label for _, label in reports)) / (2 + n),
        "frozen": binary_posterior(.5, probs(frozen)),
        "retrieval": mean(p if label else 1-p for label, p in probs(cumulative)),
        "cumulative": binary_posterior(.5, probs(cumulative)),
        "recent": binary_posterior(.5, r),
        "tempered_recent": binary_posterior(.5, [(label, softened(p)) for label, p in r]),
    }


def run_case(domain, gold, votes, gold_ref, vote_ref, scenario, seed=9481, *, delay=0):
    if delay < 0:
        raise ValueError('negative outcome delay')
    rng = Random(seed)
    items = sorted(set(gold) & set(votes))
    # Explicit balanced item selection; no claim of chronological collection
    # order or natural class prevalence. Gold used only to stratify the split.
    strata = [[item for item in items if gold[item] == value] for value in (False, True)]
    for group in strata:
        rng.shuffle(group)
    train = [item for group in strata for item in group[:min(30, len(group)//3)]]
    test = [item for group in strata for item in group[min(30, len(group)//3):][:60]]
    rng.shuffle(train)
    rng.shuffle(test)
    assert train and test and not set(train) & set(test)
    learner, released = learner_for(domain, gold_ref)
    def observations(item):
        rows = sorted(votes[item].items())
        rng.shuffle(rows)
        return rows[:10]
    for item in ([] if scenario == "unfamiliar" else train):
        record(learner, released, domain, item, observations(item), gold[item], vote_ref)
    frozen = learner.reliability_profile(domain, default=.5)
    results = defaultdict(list)
    early = defaultdict(list)
    late = defaultdict(list)
    query_count = 0
    experts = ("majority", "retrieval", "cumulative", "recent", "tempered_recent",
               "conditional", "conditional_tempered")
    policy = AdaptiveReasoningPolicy(experts)
    policy_store = InMemoryBrainStore()
    def resolve_strategy(item):
        if item not in released:
            return None
        return IndependentResolution(item, released[item], "published_reference",
                                     f"gold/{domain}/{item}", f"{gold_ref}#{item}")
    ledger = ReasoningExperienceLedger(policy_store, domain=domain, experts=experts,
                                     resolver=resolve_strategy,
                                     allowed_verifiers=frozenset({"published_reference"}))
    pending = []
    def release_outcome(item, reports, truth, expert_predictions):
        record(learner, released, domain, item, reports, truth, vote_ref)
        policy.observe(expert_predictions, truth)
        assert ledger.resolve(item)
    for index, item in enumerate(test):
        reports = observations(item)
        if scenario == "missing":
            reports = [row for row in reports if rng.random() >= .65]
        if scenario == "drift":
            # Change half of worker identities consistently after warm-up.
            reports = [(w, not v if int(hashlib.sha256(w.encode()).hexdigest(), 16) % 2 == 0 else v)
                       for w, v in reports]
        current = learner.reliability_profile(domain, default=.5)
        recent = learner.reliability_profile(domain, default=.5, recent_window=12)
        assert item not in released
        predictions = score(reports, domain, frozen, current, recent)
        pooled, conditional = learner.conditional_profile(domain)
        likelihoods = [(label, *conditional.get(f"{domain}/{worker}", pooled))
                       for worker, label in reports]
        predictions["conditional"] = conditional_binary_posterior(.5, likelihoods)
        predictions["conditional_tempered"] = conditional_binary_posterior(.5, likelihoods, effective_terms=4)
        expert_predictions = {name: predictions[name] for name in experts}
        predictions["equal_blend"] = mean(expert_predictions.values())
        predictions["adaptive_blend"] = policy.predict(expert_predictions)
        # Reconstruct the policy from its durable event contract, rather than
        # carrying a process-local trained selector between predictions.
        if delay:
            predictions["durable_blend"] = ledger.forecast(item, expert_predictions,
                origins=tuple(f"vote/{domain}/{w}/{item}" for w, _ in reports),
                evidence_refs=tuple(f"{vote_ref}#{w}/{item}" for w, _ in reports))
            assert abs(predictions["durable_blend"] - predictions["adaptive_blend"]) < 1e-12
            # Explicit conservative comparator: shrink adaptive deviations
            # toward neutral, without tuning on the evaluation outcomes.
            predictions["conservative_blend"] = .5 + .75 * (predictions["durable_blend"] - .5)
        if not reports:
            assert all(p == .5 for p in predictions.values())
        assert policy.resolved == max(0, index - delay)
        truth = gold[item]
        for method, prob in predictions.items():
            results[method].append((truth, prob))
            (early if index < len(test)//2 else late)[method].append((truth, prob))
        query_count += len(reports)
        # Prequential: only after every policy has predicted may reference
        # truth update reliability. All adaptive methods have same history.
        if delay:
            pending.append((item, reports, truth, expert_predictions))
            if len(pending) > delay:
                release_outcome(*pending.pop(0))
        else:
            record(learner, released, domain, item, reports, truth, vote_ref)
            policy.observe(expert_predictions, truth)
    pending_before_flush = len(pending)
    if delay:
        assert ledger.status()["pending_count"] == pending_before_flush
        for entry in pending:
            release_outcome(*entry)
        assert ledger.status()["resolved_count"] == len(test)
    return {
        "domain": domain, "scenario": scenario, "source_items": len(items),
        "seed": seed, "outcome_delay": delay, "pending_at_evaluation_end": pending_before_flush,
        "final_policy_weights": policy.weights(),
        "training_items": 0 if scenario == "unfamiliar" else len(train),
        "evaluation_items": len(test), "reports": query_count,
        "metrics": {method: metrics(rows) for method, rows in results.items()},
        "early_brier": {method: metrics(rows)["brier"] for method, rows in early.items()},
        "late_brier": {method: metrics(rows)["brier"] for method, rows in late.items()},
    }


def main():
    datasets = [
        ("bird_species", *bird_rows(fetch("bird_gold"), fetch("bird_votes")), SOURCES["bird_gold"][0], SOURCES["bird_votes"][0]),
        ("biomedical_text_relation", *cause_rows(fetch("cause_gold"), fetch("cause_votes")), SOURCES["cause_gold"][0], SOURCES["cause_votes"][0]),
        ("sentiment_polarity", *cause_rows(fetch("sentiment_gold"), fetch("sentiment_votes")), SOURCES["sentiment_gold"][0], SOURCES["sentiment_votes"][0]),
    ]
    for domain, gold, votes, gold_ref, vote_ref in datasets:
        for scenario in ("stationary", "missing", "drift", "unfamiliar"):
            report = run_case(domain, gold, votes, gold_ref, vote_ref, scenario)
            print("BRAIN_EXTERNAL_BENCHMARK " + json.dumps(report, sort_keys=True), flush=True)
        for scenario in ("missing", "drift", "unfamiliar"):
            report = run_case(domain, gold, votes, gold_ref, vote_ref, scenario, delay=10)
            print("BRAIN_DELAYED_BENCHMARK " + json.dumps(report, sort_keys=True), flush=True)


if __name__ == "__main__":
    main()
