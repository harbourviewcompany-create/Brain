from brain.learning import AdaptiveReasoningPolicy, FactualAssertion, FactualSourceLearning, IndependentResolution, ReasoningExperienceLedger, conditional_binary_posterior
from brain.memory import InMemoryBrainStore
from tools.evaluate_external_learning import bird_rows, cause_rows, run_case, score

def test_recent_reliability_retains_history_and_restricts_domain():
    store = InMemoryBrainStore()
    learner = FactualSourceLearning(
        store, resolver=lambda a: IndependentResolution(a.claim_id, True, "gold", "gold/" + a.claim_id, "reference/" + a.claim_id),
        allowed_verifiers=frozenset({"gold"}),
    )
    for i in range(30):
        item = str(i)
        learner.record(FactualAssertion(item, "a", "worker", "vote/" + item, "raw/" + item, i < 20))
    assert learner.reliability("worker", "a") > .5
    assert learner.reliability("worker", "a", recent_window=10) < .2
    assert learner.reliability("worker", "unfamiliar", default=.5) == .5
    assert len(store.events) == 30

def test_external_parsers_and_no_observation_abstention():
    gold, votes = bird_rows("{1: true, 2: false}", "3: {1: true, 2: false}")
    assert gold == {"1": True, "2": False}
    assert votes["1"] == {"3": True}
    gold, votes = cause_rows("task,true_label\n1,yes\n", "task,worker,label\n1,w1,no\n")
    assert gold["1"] and not votes["1"]["w1"]
    assert set(score([], "a", {}, {}, {}).values()) == {.5}

def test_prequential_experiment_uses_disjoint_training_and_evaluation():
    gold = {str(i): i % 2 == 0 for i in range(40)}
    votes = {i: {"worker": value} for i, value in gold.items()}
    report = run_case("fixture", gold, votes, "gold", "votes", "unfamiliar")
    assert report["training_items"] == 0
    assert report["evaluation_items"] > 0
    assert report["metrics"]["frozen"]["brier"] == .25


def test_asymmetric_likelihood_distinguishes_bias_from_accuracy():
    import pytest
    # Always-negative tendency: equally likely negative response under both
    # truth states, hence no information even if marginal accuracy is high.
    assert conditional_binary_posterior(.5, [(False, .1, .9)]) == pytest.approx(.5)
    assert conditional_binary_posterior(.5, [(True, .8, .9)]) == pytest.approx(8/9)
    assert conditional_binary_posterior(.5, [(False, .8, .9)]) == pytest.approx(2/11)
    assert conditional_binary_posterior(.5, []) == .5
    assert conditional_binary_posterior(.5, [(True, .8, .9)] * 10, effective_terms=4) < conditional_binary_posterior(.5, [(True, .8, .9)] * 10)


def test_conditional_profiles_use_class_specific_released_outcomes():
    store = InMemoryBrainStore()
    learner = FactualSourceLearning(
        store,
        resolver=lambda a: IndependentResolution(a.claim_id, a.claim_id.startswith("positive"), "gold",
                                                 "gold/" + a.claim_id, "reference/" + a.claim_id),
        allowed_verifiers=frozenset({"gold"}),
    )
    for label in ("positive", "negative"):
        for i in range(12):
            item = f"{label}/{i}"
            learner.record(FactualAssertion(item, "domain", "always_negative", "vote/" + item,
                                            "raw/" + item, False))
    pooled, profiles = learner.conditional_profile("domain")
    sensitivity, specificity = profiles["always_negative"]
    assert sensitivity < .2 and specificity > .8
    assert learner.conditional_profile("unfamiliar") == ((.5, .5), {})
    assert pooled[0] < .2 and pooled[1] > .8


def test_policy_learns_from_past_only_and_adapts_to_reversal():
    policy = AdaptiveReasoningPolicy(("a", "b"))
    forecasts = {"a": .9, "b": .1}
    assert policy.predict(forecasts) == .5
    assert policy.resolved == 0
    for _ in range(40):
        policy.predict(forecasts)
        policy.observe(forecasts, True)
    assert policy.weights()["a"] > .95
    assert policy.predict(forecasts) > .85
    for _ in range(40):
        policy.predict(forecasts)
        policy.observe(forecasts, False)
    assert policy.weights()["b"] > .95
    assert policy.predict(forecasts) < .15
    assert policy.predict({"a": .5, "b": .5}) == .5
    assert policy.resolved == 80


def test_policy_rejects_invalid_forecasts_and_keeps_domain_state_separate():
    import pytest
    a = AdaptiveReasoningPolicy(("a", "b"))
    b = AdaptiveReasoningPolicy(("a", "b"))
    with pytest.raises(ValueError):
        a.observe({"a": .9, "b": float("nan")}, True)
    with pytest.raises(ValueError):
        a.predict({"a": .9})
    with pytest.raises(ValueError):
        a.observe({"a": .9, "b": .1}, 1)
    a.observe({"a": .9, "b": .1}, True)
    assert a.weights()["a"] > .5
    assert b.weights()["a"] == .5
    assert a.resolved == 1 and b.resolved == 0


def test_strategy_ledger_delayed_resolution_and_restart(tmp_path):
    import pytest
    from brain.adapters.turso import TursoDatabase, TursoEventStore

    path = str(tmp_path / "strategy.sqlite")
    released = {}
    def resolver(claim):
        return released.get(claim)
    def service(db, domain="a"):
        return ReasoningExperienceLedger(TursoEventStore(db), domain=domain, experts=("a", "b"),
                                        resolver=resolver, allowed_verifiers=frozenset({"gold"}))
    db = TursoDatabase(path)
    ledger = service(db)
    forecasts = {"a": .9, "b": .1}
    assert ledger.forecast("one", forecasts, origins=("report/one",), evidence_refs=("raw/one",)) == .5
    assert ledger.forecast("two", forecasts) == .5
    assert not ledger.resolve("one")
    with pytest.raises(ValueError):
        ledger.resolve("unknown")
    assert ledger.status()["pending_count"] == 2
    db.close()

    db = TursoDatabase(path)
    ledger = service(db)
    assert ledger.status()["pending_count"] == 2
    released["two"] = IndependentResolution("two", True, "gold", "gold/two", "reference/two")
    assert ledger.resolve("two")
    assert not ledger.resolve("two")
    assert ledger.forecast("one", forecasts, origins=("report/one",), evidence_refs=("raw/one",)) == .5
    with pytest.raises(ValueError):
        ledger.forecast("one", {"a": .8, "b": .2}, origins=("report/one",), evidence_refs=("raw/one",))
    assert ledger.forecast("three", forecasts) > .5
    released["one"] = IndependentResolution("one", True, "gold", "report/one", "reference/one")
    with pytest.raises(ValueError):
        ledger.resolve("one")
    released["one"] = IndependentResolution("one", False, "gold", "gold/one", "reference/one")
    assert ledger.resolve("one")
    status = ledger.status()
    assert status["resolved_count"] == 2 and status["pending_count"] == 1
    assert status["weights"]["b"] > .5
    assert service(db, "other").status()["forecast_count"] == 0
    db.close()

    db = TursoDatabase(path)
    assert service(db).status() == status
    released["one"] = IndependentResolution("one", True, "gold", "gold/one", "reference/one")
    with pytest.raises(ValueError):
        service(db).resolve("one")
    db.close()


def test_delayed_experiment_preserves_prediction_before_label_release():
    gold = {str(i): i % 2 == 0 for i in range(60)}
    votes = {i: {"worker": y} for i, y in gold.items()}
    report = run_case("fixture", gold, votes, "gold", "votes", "unfamiliar", delay=10)
    assert report["pending_at_evaluation_end"] == 10
    assert report["metrics"]["durable_blend"] == report["metrics"]["adaptive_blend"]
    assert report["metrics"]["frozen"]["brier"] == .25
