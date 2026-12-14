"""Independent-resolution and temporally held-out source-learning experiments."""
from __future__ import annotations

import json
from math import log
from random import Random
from statistics import mean
from uuid import uuid4

import pytest

from brain.adapters.turso import TursoDatabase, TursoEventStore
from brain.learning import FactualAssertion, FactualSourceLearning, IndependentResolution, binary_posterior
from brain.memory import InMemoryBrainStore


def assertion(claim, source="s", domain="regulation", asserted=True):
    return FactualAssertion(claim, domain, source, f"report/{source}/{claim}", f"raw/{source}/{claim}", asserted)


def resolution(a, truth=True):
    return IndependentResolution(a.claim_id, truth, "fixture-truth", f"truth/{a.claim_id}", f"answer/{a.claim_id}")


def service(store, resolver):
    return FactualSourceLearning(store, resolver=resolver, allowed_verifiers=frozenset({"fixture-truth"}))


def test_factual_learning_requires_configured_independent_verifier():
    store = InMemoryBrainStore()
    a = assertion("c")
    with pytest.raises(PermissionError):
        FactualSourceLearning(store).record(a)
    assert service(store, lambda _: None).record(a) is False
    with pytest.raises(ValueError):
        service(store, lambda _: IndependentResolution("c", True, "s", "other", "other")).record(a)
    with pytest.raises(ValueError):
        service(store, lambda _: IndependentResolution("c", True, "fixture-truth", a.origin_id, "other")).record(a)
    with pytest.raises(ValueError):
        service(store, lambda _: resolution(assertion("different"))).record(a)
    assert not store.events


def test_learning_deduplicates_and_rejects_conflicting_resolution():
    store = InMemoryBrainStore()
    a = assertion("c")
    learner = service(store, resolution)
    assert learner.record(a)
    assert not learner.record(a)
    with pytest.raises(ValueError):
        service(store, lambda x: resolution(x, False)).record(a)
    assert len(store.events) == 1


def test_domain_learning_survives_restart(tmp_path):
    path = str(tmp_path / "fact.sqlite")
    db = TursoDatabase(path)
    learner = service(TursoEventStore(db), resolution)
    for i in range(8):
        assert learner.record(assertion(str(i)))
    db.close()
    db = TursoDatabase(path)
    replay = service(TursoEventStore(db), resolution)
    assert replay.reliability("s", "regulation") == pytest.approx(10 / 12)
    assert replay.reliability("s", "forecasting") == 0.65
    assert not replay.record(assertion("0"))
    db.close()


def test_binary_posterior_neutral_and_opposing():
    assert binary_posterior(0.5, [(True, 0.8)]) == pytest.approx(0.8)
    assert binary_posterior(0.5, [(True, 0.8), (False, 0.8)]) == pytest.approx(0.5)
    assert binary_posterior(0.5, [(True, 0.2)]) == pytest.approx(0.2)
    with pytest.raises(ValueError):
        binary_posterior(0.5, [(True, float("nan"))])


def test_commercial_outcome_changes_utility_not_factual_authority(tmp_path):
    from brain.adapters.turso_learning_store import TursoSourceStore
    from brain.adapters.turso import TursoDatabase
    db = TursoDatabase(str(tmp_path / "utility.sqlite"))
    columns = {r["name"] for r in db.fetchall("PRAGMA table_info(sources)")}
    assert {"authority_score", "historical_utility"} <= columns
    db.execute("INSERT INTO sources(id,key,authority_score,historical_utility) VALUES (?,?,?,?)",
               (str(uuid4()), "s", 0.8, 0.5))
    db.commit()
    TursoSourceStore(db).apply_utility_delta("s", -0.2)
    row = db.fetchone("SELECT authority_score,historical_utility FROM sources WHERE key='s'")
    assert row["authority_score"] == pytest.approx(0.8)
    assert row["historical_utility"] == pytest.approx(0.4)
    db.close()


def experiment(seed):
    rng = Random(seed)
    # Different accuracy by domain; source identity is the only feature.
    profiles = {"regulation": (0.94, 0.72, 0.18),
                "forecasting": (0.21, 0.78, 0.91)}
    store = InMemoryBrainStore()
    training_truth = {}
    learner = service(store, lambda a: resolution(a, training_truth[a.claim_id]))
    # Chronological separation: only training outcomes reach the learner.
    for domain, rates in profiles.items():
        for i in range(100):
            key = f"train/{domain}/{i}"
            truth = rng.random() < 0.5
            training_truth[key] = truth
            for j, rate in enumerate(rates):
                report = truth if rng.random() < rate else not truth
                learner.record(assertion(key, str(j), domain, report))
    predictions = {name: [] for name in ("majority", "frozen", "retrieved_mean", "adaptive")}
    for domain, rates in profiles.items():
        learned = [learner.reliability(str(j), domain) for j in range(3)]
        for _ in range(400):
            truth = rng.random() < 0.5
            reports = [truth if rng.random() < rate else not truth for rate in rates]
            values = {
                "majority": (sum(reports) + 1) / 5,
                "frozen": binary_posterior(0.5, list(zip(reports, [0.65] * 3))),
                # Simple retrieval baseline gets exactly the same training
                # summaries and test reports, but averages the source opinions.
                "retrieved_mean": mean(r if signal else 1 - r for signal, r in zip(reports, learned)),
                "adaptive": binary_posterior(0.5, list(zip(reports, learned))),
            }
            for name, prob in values.items():
                predictions[name].append((truth, prob))
    def metrics(rows):
        return {
            "brier_loss": mean((p - int(y)) ** 2 for y, p in rows),
            "log_loss": mean(-log(p if y else 1 - p) for y, p in rows),
            "accuracy": mean(0.5 if p == 0.5 else float((p > 0.5) == y) for y, p in rows),
        }
    return {"seed": seed, "train_claims": 200, "held_out_claims": 800,
            "metrics": {name: metrics(rows) for name, rows in predictions.items()}}


def test_experience_improves_unseen_synthetic_claims():
    for seed in (6287, 17021, 91823):
        report = experiment(seed)
        print("BRAIN_CONTINUAL_BENCHMARK " + json.dumps(report, sort_keys=True))
        candidate = report["metrics"]["adaptive"]
        for comparator in ("majority", "frozen", "retrieved_mean"):
            old = report["metrics"][comparator]
            assert candidate["brier_loss"] < old["brier_loss"]
            assert candidate["log_loss"] < old["log_loss"]
            # No material regression relative to the stronger retrieval arm;
            # strict improvement over frozen and majority remains required.
            if comparator == "retrieved_mean":
                assert candidate["accuracy"] >= old["accuracy"] - 0.02
            else:
                assert candidate["accuracy"] > old["accuracy"]


def _external_benchmark_fixture():
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from tools.verify_cognitive_checkpoint import digest, encode

    key = Ed25519PrivateKey.generate()
    claims = [{"claim_id": str(i), "claim_sha256": digest({"claim": i}),
               "probability": p, "baseline_probability": .5,
               "forecast_at": "2026-01-01T00:00:00+00:00", "evidence_origins": ["forecast-source"]}
              for i, p in enumerate([.9, .2, .8])]
    forecasts = {"format": "brain-binary-forecasts-v1", "dataset_id": "synthetic-fixture",
                 "producer_id": "brain", "declared_training_claim_ids": ["train"], "claims": claims}
    labels = {"format": "brain-external-adjudications-v1", "dataset_id": "synthetic-fixture",
              "verifier_id": "fixture-adjudicator", "forecast_sha256": digest(forecasts),
              "claims": [{"claim_id": row["claim_id"], "claim_sha256": row["claim_sha256"],
                          "status": "resolved", "truth": y, "origin_id": "fixture-reference",
                          "evidence_ref": "fixture/answer/" + row["claim_id"],
                          "adjudicated_at": "2026-01-02T00:00:00+00:00"}
                         for row, y in zip(claims[:2], [True, False], strict=True)]}
    return key, forecasts, labels, lambda: {"manifest": labels, "signature": key.sign(encode(labels)).hex()}


def test_external_benchmark_scores_frozen_forecasts_and_reports_missing_truth():
    from tools.evaluate_external_factual_accuracy import evaluate
    from tools.verify_cognitive_checkpoint import digest
    key, forecasts, labels, signed = _external_benchmark_fixture()
    result = evaluate(forecasts, signed(), key.public_key(),
                      expected_forecasts_sha256=digest(forecasts), expected_truth_sha256=digest(labels))
    assert result["coverage"] == pytest.approx(2 / 3)
    assert result["unresolved_claim_ids"] == ["2"]
    assert result["candidate"]["brier_loss"] == pytest.approx(.025)
    assert result["baseline"]["brier_loss"] == pytest.approx(.25)
    assert result["candidate"]["decision_accuracy"] == 1
    assert not result["external_factual_accuracy_certified"]


@pytest.mark.parametrize("damage", ["forecast_anchor", "truth_anchor", "same_origin", "training_overlap", "time", "claim_hash"])
def test_external_benchmark_rejects_invalid_evidence_contract(damage):
    from tools.evaluate_external_factual_accuracy import evaluate
    from tools.verify_cognitive_checkpoint import digest
    key, forecasts, labels, signed = _external_benchmark_fixture()
    expected_forecast = digest(forecasts)
    expected_truth = digest(labels)
    if damage == "forecast_anchor":
        forecasts["claims"][0]["probability"] = .1
    elif damage == "truth_anchor":
        labels["claims"][0]["truth"] = False
    else:
        if damage == "same_origin":
            labels["claims"][0]["origin_id"] = "forecast-source"
        elif damage == "training_overlap":
            forecasts["declared_training_claim_ids"] = ["0"]
        elif damage == "time":
            labels["claims"][0]["adjudicated_at"] = forecasts["claims"][0]["forecast_at"]
        else:
            labels["claims"][0]["claim_sha256"] = digest("wrong")
        expected_forecast = digest(forecasts)
        labels["forecast_sha256"] = expected_forecast
        expected_truth = digest(labels)
    with pytest.raises(ValueError):
        evaluate(forecasts, signed(), key.public_key(),
                 expected_forecasts_sha256=expected_forecast, expected_truth_sha256=expected_truth)
