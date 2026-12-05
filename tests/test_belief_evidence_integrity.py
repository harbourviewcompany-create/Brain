"""Confidence must track the breadth of evidence, not the volume of submissions.

Two defects motivated these tests:

* repeating one claim from one source walked a belief from 0.5 to certainty in
  three POSTs, because every submission applied a fresh additive nudge; and
* CONTESTED latched forever, because evidence sets only grow and the contested
  branch was evaluated before every confidence threshold -- so one stale
  objection pinned a belief to `contested` at confidence 1.0, and no belief that
  had ever been contested could reach `rejected`.
"""

from __future__ import annotations

from fastapi.testclient import TestClient

from apps.api.main import app
from brain.beliefs import BeliefEngine, evidence_fingerprint, rebuild_fingerprints
from brain.domain import Belief, BeliefState, Evidence
from tests.conftest import TEST_API_KEY

client = TestClient(app, headers={"x-api-key": TEST_API_KEY})


def _support(engine: BeliefEngine, belief: Belief, claim: str, source: str, reliability=1.0):
    return engine.apply_evidence(belief, Evidence(claim=claim, source_id=source, reliability=reliability), True)


def _contradict(engine: BeliefEngine, belief: Belief, claim: str, source: str, reliability=1.0):
    return engine.apply_evidence(belief, Evidence(claim=claim, source_id=source, reliability=reliability), False)


# --- deduplication ------------------------------------------------------


def test_repeating_one_claim_does_not_move_confidence():
    engine = BeliefEngine()
    belief = Belief(statement="a market is expanding", confidence=0.5)

    first = _support(engine, belief, "the market grew", "analyst-1", 0.8)
    moved_to = first.confidence
    assert moved_to > 0.5

    repeated = first
    for _ in range(5):
        repeated = _support(engine, repeated, "the market grew", "analyst-1", 0.8)
    assert repeated.confidence == moved_to


def test_repeat_still_records_provenance():
    """A restatement is not new information, but the ledger still shows it."""
    engine = BeliefEngine()
    belief = _support(engine, Belief(statement="s", confidence=0.5), "claim", "src")
    again = _support(engine, belief, "claim", "src")
    assert len(again.supporting_evidence) == 2
    assert len(again.evidence_fingerprints) == 1


def test_same_evidence_object_reapplied_cannot_reach_certainty():
    engine = BeliefEngine()
    belief = Belief(statement="s", confidence=0.5)
    evidence = Evidence(claim="c", source_id="src", reliability=0.8)
    for _ in range(10):
        belief = engine.apply_evidence(belief, evidence, True)
    assert belief.confidence < 0.75
    assert len(belief.supporting_evidence) == 1


def test_fingerprint_ignores_case_and_whitespace():
    a = Evidence(claim="The  Market   Grew", source_id="Analyst-1", reliability=0.5)
    b = Evidence(claim="the market grew", source_id="analyst-1", reliability=0.9)
    assert evidence_fingerprint(a, True) == evidence_fingerprint(b, True)


def test_fingerprint_separates_stance():
    evidence = Evidence(claim="c", source_id="s", reliability=0.5)
    assert evidence_fingerprint(evidence, True) != evidence_fingerprint(evidence, False)


def test_distinct_sources_still_accumulate_with_diminishing_returns():
    engine = BeliefEngine()
    belief = Belief(statement="s", confidence=0.5)
    steps = []
    for i in range(5):
        belief = _support(engine, belief, f"claim-{i}", f"source-{i}", 0.8)
        steps.append(belief.confidence)

    deltas = [b - a for a, b in zip([0.5, *steps], steps)]
    assert all(d > 0 for d in deltas), "independent corroboration must still raise confidence"
    assert deltas == sorted(deltas, reverse=True), "each further item must move less than the last"


# --- state recomputation ------------------------------------------------


def test_contested_resolves_once_one_side_dominates():
    engine = BeliefEngine()
    belief = _contradict(engine, Belief(statement="s", confidence=0.5), "objection", "sceptic")
    for i in range(20):
        belief = _support(engine, belief, f"support-{i}", f"source-{i}")
    assert belief.state is BeliefState.ESTABLISHED


def test_a_belief_that_was_contested_can_still_be_rejected():
    engine = BeliefEngine()
    belief = _support(engine, Belief(statement="s", confidence=0.5), "yes", "a", 0.9)
    for i in range(12):
        belief = _contradict(engine, belief, f"no-{i}", f"sceptic-{i}")
    assert belief.state is BeliefState.REJECTED


def test_genuinely_balanced_evidence_is_contested():
    engine = BeliefEngine()
    belief = _support(engine, Belief(statement="s", confidence=0.5), "yes", "a", 0.9)
    belief = _contradict(engine, belief, "no", "b", 0.9)
    assert belief.state is BeliefState.CONTESTED


def test_contested_holds_while_the_minority_stays_material():
    engine = BeliefEngine()
    belief = Belief(statement="s", confidence=0.5)
    for i in range(3):
        belief = _support(engine, belief, f"yes-{i}", f"pro-{i}")
    for i in range(2):
        belief = _contradict(engine, belief, f"no-{i}", f"con-{i}")
    assert belief.state is BeliefState.CONTESTED


# --- durability ---------------------------------------------------------


def test_fingerprints_rebuild_from_linked_evidence():
    """Stores reconstruct the dedup set on hydrate; it is derived, not stored."""
    engine = BeliefEngine()
    evidence = Evidence(claim="c", source_id="src", reliability=0.8)
    belief = engine.apply_evidence(Belief(statement="s", confidence=0.5), evidence, True)
    after_restart = Belief(
        statement=belief.statement,
        confidence=belief.confidence,
        state=belief.state,
        id=belief.id,
        supporting_evidence=set(belief.supporting_evidence),
        contradicting_evidence=set(belief.contradicting_evidence),
        version=belief.version,
    )
    assert after_restart.evidence_fingerprints == set()

    rebuild_fingerprints(after_restart, {evidence.id: evidence})
    assert after_restart.evidence_fingerprints == belief.evidence_fingerprints

    unchanged = engine.apply_evidence(after_restart, Evidence(claim="c", source_id="src", reliability=0.8), True)
    assert unchanged.confidence == belief.confidence


# --- reachable through the public API -----------------------------------


def test_replaying_one_claim_through_learn_cannot_manufacture_certainty():
    created = client.post(
        "/beliefs",
        json={"statement": "replayed claim integrity", "confidence": 0.5},
    ).json()

    confidences = []
    for _ in range(5):
        response = client.post(
            "/learn",
            json={
                "belief_id": created["id"],
                "claim": "identical claim",
                "source_id": "identical-source",
                "reliability": 0.8,
                "supports": True,
            },
        )
        assert response.status_code == 200
        confidences.append(response.json()["confidence"])

    assert len(set(confidences)) == 1, "replays must not compound"
    assert confidences[0] < 0.85


def test_approvable_state_matches_the_agency_state_the_backend_uses():
    """The cockpit filters approvals on `state`, which must stay in step.

    AgencyAction serializes `state` and `approval_status`, never `status`, and
    GovernedAgency.approve() accepts only AgencyState.APPROVAL_REQUIRED. A
    cockpit filtering on any other field or value shows an empty inbox and
    leaves real pending actions unapprovable.
    """
    from pathlib import Path

    from brain.cognitive_organism import AgencyState

    page = Path(__file__).resolve().parents[1] / "apps/observatory/src/app/approvals/page.tsx"
    source = page.read_text(encoding="utf-8")

    assert f'"{AgencyState.APPROVAL_REQUIRED.value}"' in source
    assert "a.state" in source, "the filter must read the state field"
    assert "a.status" not in source, "AgencyAction has no status field"


def test_endogenous_thought_cannot_corroborate_or_reject_a_belief():
    engine = BeliefEngine()
    belief = Belief(statement="External claim", confidence=0.5)
    for stance in (True, False):
        for index in range(12):
            thought = Evidence(claim=f"generated hypothesis {index}", source_id="endogenous", reliability=1.0)
            belief = engine.apply_evidence(belief, thought, stance)
    assert belief.confidence == 0.5
    assert not belief.supporting_evidence
    assert not belief.contradicting_evidence
    assert not belief.evidence_fingerprints
    external = Evidence(claim="measured external result", source_id="fixture-lab", reliability=0.8)
    assert engine.apply_evidence(belief, external, True).confidence > 0.5


def test_internal_evidence_metadata_is_not_independent_corroboration():
    engine = BeliefEngine()
    belief = Belief(statement="Claim", confidence=0.5)
    thought = Evidence(claim="generated", source_id="model", reliability=1.0, metadata={"endogenous": True})
    assert engine.apply_evidence(belief, thought, True).confidence == 0.5


def test_rehydration_excludes_historical_endogenous_fingerprints():
    thought = Evidence(claim="generated", source_id="endogenous", reliability=1.0)
    external = Evidence(claim="measured", source_id="fixture-lab", reliability=0.8)
    belief = Belief(statement="Claim", confidence=0.5, supporting_evidence={thought.id, external.id})
    rebuild_fingerprints(belief, {thought.id: thought, external.id: external})
    assert belief.evidence_fingerprints == {evidence_fingerprint(external, True)}
    # Historical linkage is not erased; confidence repair requires audited replay.
    assert thought.id in belief.supporting_evidence


def test_shared_origin_is_not_independent_corroboration():
    engine = BeliefEngine()
    belief = Belief(statement="Licence active")
    first = Evidence("Original notice", "regulator", 0.8, metadata={"evidence_origin_id": "record-A"})
    belief = engine.apply_evidence(belief, first, True)
    confidence = belief.confidence
    reports = [first]
    for index in range(12):
        copied = Evidence(f"Rephrased article {index}", f"publisher-{index}", 0.8,
                          metadata={"evidence_origin_id": "record-A"})
        reports.append(copied)
        belief = engine.apply_evidence(belief, copied, True)
    assert belief.confidence == confidence
    assert len(belief.supporting_evidence) == 13
    assert len(belief.evidence_fingerprints) == 1
    rebuild_fingerprints(belief, {e.id: e for e in reports})
    assert len(belief.evidence_fingerprints) == 1
    distinct = Evidence("Independent inspection", "inspector", 0.8, metadata={"evidence_origin_id": "record-B"})
    assert engine.apply_evidence(belief, distinct, True).confidence > confidence


def test_origin_labels_do_not_authenticate_source_or_override_internal_guard():
    engine = BeliefEngine()
    belief = Belief(statement="Licence active")
    thought = Evidence("Speculation", "endogenous", 1.0, metadata={"evidence_origin_id": "claimed-original"})
    assert engine.apply_evidence(belief, thought, True).confidence == 0.5
    report = Evidence("Claim", "unknown", 0.0, metadata={"evidence_origin_id": "claimed-original"})
    assert engine.apply_evidence(belief, report, True).confidence == 0.5
    invalid = Evidence("Claim", "unknown", 0.8, metadata={"evidence_origin_id": {"bad": "value"}})
    plain = Evidence("Claim", "unknown", 0.8)
    assert evidence_fingerprint(invalid, True) == evidence_fingerprint(plain, True)


def test_shared_origin_survives_cognitive_event_replay():
    from brain.cycle import CognitiveCycle, CognitiveStimulus
    from brain.memory import InMemoryBrainStore

    store = InMemoryBrainStore()
    cycle = CognitiveCycle(store, attention_threshold=-100)
    first = cycle.process(CognitiveStimulus(
        content="First report", source_id="publisher-A", claim="Licence active",
        source_reliability=0.8, metadata={"evidence_origin_id": "notice-001"},
    ))
    confidence = cycle._belief_cache[first.belief_id].confidence
    restarted = CognitiveCycle(store, attention_threshold=-100)
    restarted.hydrate_beliefs(from_checkpoint=False)
    second = restarted.process(CognitiveStimulus(
        content="Copied report", source_id="publisher-B", claim="Licence still active",
        belief_id=first.belief_id, source_reliability=0.8,
        metadata={"evidence_origin_id": "notice-001"},
    ))
    assert restarted._belief_cache[first.belief_id].confidence == confidence
    event = next(e for e in store.events if e.event_type == "evidence.created" and e.aggregate_id == second.evidence_id)
    assert event.payload["evidence_origin_id"] == "notice-001"
