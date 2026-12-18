from datetime import timedelta

import pytest

from brain.adapters.turso import TursoDatabase, TursoEventStore
from brain.adapters.turso_cognition import TursoSensoryInbox
from brain.cycle import CognitiveCycle, CognitiveStimulus
from brain.domain import utcnow
from tools.assess_cognitive_recovery import verify_recovery


def make_snapshot(path, *, complete=False, ambiguous=False, archive=False):
    db = TursoDatabase(str(path))
    try:
        inbox = TursoSensoryInbox(db)
        owner = inbox.acquire_execution()
        item_id = inbox.enqueue(source_key="fixture", content="private report", claim="claim")
        item = inbox.claim_next(owner)
        staged = inbox.stage_cycle(owner)
        result = CognitiveCycle(staged).process(CognitiveStimulus(
            content="private report", source_id="fixture", claim="claim",
            metadata={"inbox_id": str(item_id), "claim_attempt": item["attempts"]}))
        if complete or ambiguous:
            inbox.commit_staged_cycle(owner, item, result, staged)
        if ambiguous:
            # Model a historical torn write in an isolated forensic fixture.
            db.execute("DELETE FROM brain_cognitive_cycle_journal")
            db.execute("UPDATE brain_sensory_inbox SET status='processing',completed_at=NULL")
            db.commit()
        if archive:
            TursoEventStore(db).compact_before(utcnow() + timedelta(seconds=1))
        return str(item_id)
    finally:
        db.close()


@pytest.mark.parametrize("complete,ambiguous,expected", [
    (False, False, "unresolved_no_observed_core_effects"),
    (True, False, "core_commit_evidence_consistent"),
    (False, True, "ambiguous_claim_with_history"),
])
def test_recovery_assessment_archive_aware_and_never_authorizes_takeover(tmp_path, complete, ambiguous, expected):
    path = tmp_path / "recovery.sqlite"
    identity = make_snapshot(path, complete=complete, ambiguous=ambiguous, archive=True)
    before = path.read_bytes()
    report = verify_recovery(path)
    assert report["owner_held"]
    assert report["claims"][0]["inbox_id"] == identity
    assert report["claims"][0]["classification"] == expected
    assert not report["release_or_replay_authorized"]
    assert not report["external_executor_termination_verified"]
    assert "private report" not in str(report)
    assert path.read_bytes() == before


def test_recovery_assessment_rejects_corrupted_archive(tmp_path):
    path = tmp_path / "recovery.sqlite"
    make_snapshot(path, complete=True, archive=True)
    db = TursoDatabase(str(path))
    db.execute("UPDATE brain_event_segments SET payload=?", (b"invalid archive",))
    db.commit()
    db.close()
    with pytest.raises(ValueError, match="archive checksum"):
        verify_recovery(path)


def test_recovery_assessment_detects_missing_receipt_event(tmp_path):
    path = tmp_path / "recovery.sqlite"
    make_snapshot(path, complete=True)
    db = TursoDatabase(str(path))
    db.execute("UPDATE brain_cognitive_cycle_journal SET result=json_set(result,'$.event_ids',json('[]'))")
    db.commit()
    db.close()
    report = verify_recovery(path)
    assert report["claims"][0]["classification"] == "inconsistent_completed_claim"
    assert report["unresolved_claim_count"] == 1
