from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from uuid import uuid4

import pytest

from apps.api.turso_runtime import configure_api_module
from brain.adapters.turso import TursoDatabase, TursoEventStore
from brain.adapters.turso_cognition import SensoryClaimConflict, TursoSensoryInbox
from brain.cycle import CognitiveCycle, CognitiveCycleResult
from brain.runner import ContinuousCognitionRunner


def result():
    return CognitiveCycleResult(uuid4(), uuid4(), uuid4(), uuid4(), 0.7, False, [], [])


def test_queue_acceptance_and_completion_survive_cold_start(tmp_path):
    path = str(tmp_path / "brain.sqlite")
    db = TursoDatabase(path)
    inbox = TursoSensoryInbox(db)
    item_id = inbox.enqueue(source_key="fixture", content="observed", claim="claim")
    event = TursoEventStore(db).read_all()[0]
    assert event.aggregate_id == item_id and event.event_type == "signal.enqueued"
    db.close()

    db = TursoDatabase(path)
    inbox = TursoSensoryInbox(db)
    item = inbox.claim_next()
    assert item["id"] == item_id and item["attempts"] == 1
    run = result()
    inbox.complete_cycle(item, run)
    db.close()

    db = TursoDatabase(path)
    inbox = TursoSensoryInbox(db)
    assert inbox.stats() == {"pending": 0, "processing": 0, "completed": 1, "failed": 0, "total": 1}
    assert inbox.get_cycle(item_id)["result"]["cycle_id"] == str(run.cycle_id)
    assert inbox.claim_next() is None
    with pytest.raises(SensoryClaimConflict):
        inbox.complete_cycle(item, run)
    db.close()


def test_concurrent_connections_cannot_claim_same_observation(tmp_path):
    path = str(tmp_path / "brain.sqlite")
    a, b = TursoDatabase(path), TursoDatabase(path)
    first, second = TursoSensoryInbox(a), TursoSensoryInbox(b)
    item_id = first.enqueue(source_key="fixture", content="c", claim="x")
    with ThreadPoolExecutor(max_workers=2) as pool:
        claimed = list(pool.map(lambda inbox: inbox.claim_next(), [first, second]))
    assert [x["id"] for x in claimed if x] == [item_id]
    assert first.stats()["processing"] == 1
    a.close()
    b.close()


def test_atomic_journal_conflict_does_not_complete_second_claim(tmp_path):
    db = TursoDatabase(str(tmp_path / "brain.sqlite"))
    inbox = TursoSensoryInbox(db)
    run = result()
    for _ in range(2):
        inbox.enqueue(source_key="fixture", content="c", claim="x")
    inbox.complete_cycle(inbox.claim_next(), run)
    second = inbox.claim_next()
    with pytest.raises(Exception):
        inbox.complete_cycle(second, run)
    assert inbox.stats()["processing"] == 1
    assert inbox.get_cycle(second["id"]) is None
    inbox.fail_claim(second, "ambiguous cognitive effects")
    assert inbox.stats()["failed"] == 1
    assert inbox.claim_next() is None
    db.close()


def test_enqueue_audit_failure_rolls_back_queue(tmp_path):
    db = TursoDatabase(str(tmp_path / "brain.sqlite"))
    inbox = TursoSensoryInbox(db)
    db.execute("""CREATE TRIGGER reject_signal BEFORE INSERT ON brain_events
                  WHEN NEW.event_type='signal.enqueued'
                  BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END""")
    db.commit()
    with pytest.raises(Exception):
        inbox.enqueue(source_key="fixture", content="c", claim="x")
    assert inbox.stats()["total"] == 0
    assert TursoEventStore(db).read_all() == []
    assert db.fetchone("SELECT count(*) AS n FROM brain_event_ids")["n"] == 0
    db.close()


def test_turso_runtime_uses_shared_inbox_and_durable_run_journal(tmp_path, monkeypatch):
    monkeypatch.setenv("TURSO_DATABASE_URL", str(tmp_path / "brain.sqlite"))
    monkeypatch.delenv("BRAIN_TENANT_MODE", raising=False)
    first = SimpleNamespace()
    second = SimpleNamespace()
    a = configure_api_module(first)
    b = configure_api_module(second)
    first.heartbeat.auto_predict = False
    second.heartbeat.auto_predict = False
    queued = first.heartbeat.perceive(
        content="Regulator published a record", claim="Licence exists", source_key="fixture-regulator",
    )
    assert second.heartbeat.inbox.pending_count() == 1
    tick = second.heartbeat.tick()
    assert tick["processed_this_call"] == 1
    assert first.heartbeat.inbox.get_cycle(queued.id) is not None
    events = a.event_store.read_all()
    assert sum(e.event_type == "signal.enqueued" and e.aggregate_id == queued.id for e in events) == 1
    observed = next(e for e in events if e.event_type == "observation.received")
    assert observed.payload["metadata"]["inbox_id"] == str(queued.id)
    assert second.heartbeat.inbox.stats()["completed"] == 1
    a.db.close()
    b.db.close()


def test_crash_ambiguous_processing_claim_not_silently_replayed(tmp_path):
    path = str(tmp_path / "brain.sqlite")
    db = TursoDatabase(path)
    inbox = TursoSensoryInbox(db)
    item_id = inbox.enqueue(source_key="fixture", content="c", claim="x")
    assert inbox.claim_next()["id"] == item_id
    db.close()
    db = TursoDatabase(path)
    inbox = TursoSensoryInbox(db)
    assert inbox.claim_next() is None
    assert inbox.stats()["processing"] == 1
    assert inbox.get_cycle(item_id) is None
    db.close()


def test_durable_endogenous_tick_uses_claim_and_journal(tmp_path):
    db = TursoDatabase(str(tmp_path / "brain.sqlite"))
    inbox = TursoSensoryInbox(db)
    runner = ContinuousCognitionRunner(
        CognitiveCycle(TursoEventStore(db)), inbox,
        SimpleNamespace(save=lambda *args: None),
        auto_predict=False,
    )
    assert runner.run_once()
    assert inbox.stats()["completed"] == 1
    assert db.fetchone("SELECT count(*) AS n FROM brain_cognitive_cycle_journal")["n"] == 1
    db.close()
