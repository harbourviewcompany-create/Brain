from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from uuid import UUID, uuid4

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


def test_sequential_observations_revise_one_belief_across_cold_starts(tmp_path, monkeypatch):
    monkeypatch.setenv("TURSO_DATABASE_URL", str(tmp_path / "learning.sqlite"))
    monkeypatch.delenv("BRAIN_TENANT_MODE", raising=False)
    first = SimpleNamespace()
    a = configure_api_module(first)
    first.heartbeat.auto_predict = False
    first.heartbeat._runner.auto_predict = False
    first.heartbeat.perceive(
        content="Original register lists the licence", claim="Licence is active",
        source_key="register", source_reliability=0.8,
        metadata={"evidence_origin_id": "register-v1"},
    )
    tick = first.heartbeat.tick()
    target = UUID(tick["cycles"][0]["belief_id"])
    confidence = first.heartbeat._cycle._belief_cache[target].confidence
    assert confidence == pytest.approx(0.7)
    a.db.close()

    # Bootstrap creates other cached beliefs; it must not obscure this target.
    second = SimpleNamespace()
    b = configure_api_module(second)
    second.heartbeat.auto_predict = False
    second.heartbeat._runner.auto_predict = False
    copied = second.heartbeat.perceive(
        content="A publisher repeats the register", claim="Licence remains active",
        source_key="publisher", source_reliability=0.8, belief_id=target,
        metadata={"evidence_origin_id": "register-v1"},
    )
    tick = second.heartbeat.tick()
    assert tick["cycles"][0]["belief_id"] == str(target)
    assert second.heartbeat._cycle._belief_cache[target].confidence == confidence
    assert second.heartbeat.inbox.get_cycle(copied.id)["result"]["belief_id"] == str(target)
    second.heartbeat.perceive(
        content="A separate inspection finds the licence inactive", claim="Licence is not active",
        source_key="inspection", source_reliability=0.8, belief_id=target,
        supports=False, metadata={"evidence_origin_id": "inspection-v2"},
    )
    tick = second.heartbeat.tick()
    assert tick["cycles"][0]["belief_id"] == str(target)
    assert second.heartbeat._cycle._belief_cache[target].confidence == pytest.approx(0.5)
    b.db.close()

    third = SimpleNamespace()
    c = configure_api_module(third)
    third.heartbeat.auto_predict = False
    third.heartbeat._runner.auto_predict = False
    third.heartbeat.perceive(
        content="A third publisher repeats the inspection", claim="Licence inactive",
        source_key="publisher-2", source_reliability=0.8, belief_id=target,
        supports=False, metadata={"evidence_origin_id": "inspection-v2"},
    )
    tick = third.heartbeat.tick()
    assert tick["cycles"][0]["belief_id"] == str(target)
    assert third.heartbeat._cycle._belief_cache[target].confidence == pytest.approx(0.5)
    assert sum(e.event_type == "belief.created" and e.aggregate_id == target
               for e in c.event_store.read_all()) == 1
    assert third.heartbeat.inbox.stats()["completed"] == 4
    c.db.close()


def test_perceive_request_validates_explicit_belief_identity():
    from pydantic import ValidationError
    from apps.api.main import PerceiveRequest

    target = uuid4()
    request = PerceiveRequest(content="observed", claim="claim", belief_id=str(target))
    assert request.belief_id == target
    assert PerceiveRequest(content="observed", claim="claim").belief_id is None
    with pytest.raises(ValidationError):
        PerceiveRequest(content="observed", claim="claim", belief_id="not-a-uuid")


def test_durable_execution_reservation_excludes_other_connections(tmp_path):
    path = str(tmp_path / "owner.sqlite")
    a, b = TursoDatabase(path), TursoDatabase(path)
    first, second = TursoSensoryInbox(a), TursoSensoryInbox(b)
    with ThreadPoolExecutor(max_workers=2) as pool:
        claims = list(pool.map(lambda inbox: inbox.acquire_execution(), [first, second]))
    assert sum(claim is not None for claim in claims) == 1
    winner = first if claims[0] else second
    reservation = claims[0] or claims[1]
    with pytest.raises(SensoryClaimConflict):
        winner.release_execution((str(uuid4()), reservation[1]))
    winner.release_execution(reservation)
    newer = second.acquire_execution()
    assert newer[1] > reservation[1]
    with pytest.raises(SensoryClaimConflict):
        first.release_execution(reservation)
    second.release_execution(newer)
    a.close()
    b.close()


def test_interrupted_owner_blocks_cold_restart_without_replay(tmp_path):
    path = str(tmp_path / "interrupted.sqlite")
    db = TursoDatabase(path)
    inbox = TursoSensoryInbox(db)
    reservation = inbox.acquire_execution()
    inbox.enqueue(source_key="fixture", content="report", claim="claim")
    assert inbox.claim_next(reservation)
    db.close()
    db = TursoDatabase(path)
    inbox = TursoSensoryInbox(db)
    assert inbox.acquire_execution() is None
    assert inbox.execution_status()["held"]
    assert inbox.execution_status()["reconciliation_required"]
    with pytest.raises(SensoryClaimConflict):
        inbox.release_execution(reservation)
    db.close()


def test_heartbeat_ownership_and_stale_cached_belief_refresh(tmp_path, monkeypatch):
    monkeypatch.setenv("TURSO_DATABASE_URL", str(tmp_path / "shared.sqlite"))
    monkeypatch.delenv("BRAIN_TENANT_MODE", raising=False)
    first, second = SimpleNamespace(), SimpleNamespace()
    a, b = configure_api_module(first), configure_api_module(second)
    for service in (first.heartbeat, second.heartbeat):
        service.auto_predict = False
        service._runner.auto_predict = False
    first.heartbeat.perceive(content="Original report", claim="Claim", source_key="a", source_reliability=.8)
    reservation = first.heartbeat.inbox.acquire_execution()
    before = len(a.event_store.read_all())
    assert second.heartbeat.tick()["execution"] == "blocked"
    assert len(a.event_store.read_all()) == before
    first.heartbeat.inbox.release_execution(reservation)
    target = UUID(first.heartbeat.tick()["cycles"][0]["belief_id"])
    second.heartbeat.perceive(content="Independent opposition", claim="Not claim",
                              source_key="b", source_reliability=.8, belief_id=target, supports=False)
    assert second.heartbeat.tick()["execution"] == "completed"
    first.heartbeat.perceive(content="Independent confirmation", claim="Claim",
                             source_key="c", source_reliability=.8, belief_id=target)
    assert first.heartbeat.tick()["execution"] == "completed"
    # Compare to replay, not the first instance's original stale .7 cache.
    assert first.heartbeat._cycle._belief_cache[target].confidence == pytest.approx(.6)
    assert sum(e.event_type == "belief.seeded" for e in a.event_store.read_all()) == len(
        {e.payload["statement"] for e in a.event_store.read_all() if e.event_type == "belief.seeded"})
    assert first.heartbeat.inbox.stats()["completed"] == 3
    a.db.close()
    b.db.close()


def test_reconciliation_report_preserves_ambiguous_completed_cycle(tmp_path):
    path = str(tmp_path / "reconcile.sqlite")
    db = TursoDatabase(path)
    inbox = TursoSensoryInbox(db)
    reservation = inbox.acquire_execution()
    item = inbox.enqueue(source_key="fixture", content="private content", claim="claim")
    claim = inbox.claim_next(reservation)
    # Reconstruct a pre-transaction legacy crash fixture, not an authorized
    # runtime write. The modern public append API must reject these events.
    staged = inbox.stage_cycle(reservation)
    from brain.cycle import CognitiveStimulus
    result = CognitiveCycle(staged).process(CognitiveStimulus(
        content="report", claim="claim", source_id="fixture",
        metadata={"inbox_id": str(item), "claim_attempt": int(claim["attempts"])}))
    store = TursoEventStore(db)
    with pytest.raises(ValueError, match="protected core event"):
        store.append_many(staged.events)
    for event in staged.events:
        values = store._event_values(event)
        db.execute("INSERT INTO brain_event_ids(id, occurred_at) VALUES (?, ?)",
                   (values[0], values[-1]))
        db.execute("""INSERT INTO brain_events(
            id,event_type,aggregate_type,aggregate_id,causation_id,
            correlation_id,payload,occurred_at) VALUES (?,?,?,?,?,?,?,?)""", values)
        db.execute("""INSERT INTO brain_event_type_counts(event_type,event_count)
            VALUES (?,1) ON CONFLICT(event_type) DO UPDATE SET event_count=event_count+1""",
                   (event.event_type,))
    db.commit()
    before = list(store.read_all())
    report = inbox.reconciliation_report()
    row = report["items"][0]
    assert row["id"] == str(item)
    assert row["cycle_ids"] == [str(result.cycle_id)]
    assert row["completion_markers"] == [{"cycle_id": str(result.cycle_id), "count": 1}]
    assert not row["journal_present"] and not row["safe_to_replay"]
    assert report["automatic_recovery_authorized"] is False
    assert TursoEventStore(db).read_all() == before
    assert inbox.acquire_execution() is None
    assert "private content" not in str(report)
    db.close()


def test_maintenance_window_atomic_claim_and_no_stale_takeover(tmp_path):
    from datetime import datetime, timedelta, timezone
    from tools.zero_cost_maintenance import _claim, _finish, _ensure_run_table
    path = str(tmp_path / "maintenance.sqlite")
    a, b = TursoDatabase(path), TursoDatabase(path)
    _ensure_run_table(a)
    now = datetime.now(timezone.utc)
    with ThreadPoolExecutor(max_workers=2) as pool:
        claims = list(pool.map(lambda db: _claim(db, "window", now), [a, b]))
    assert sum(claims) == 1
    assert not _claim(b, "window", now + timedelta(days=1))
    with pytest.raises(RuntimeError):
        _finish(b, "window", now + timedelta(seconds=1), "completed", {})
    _finish(a if claims[0] else b, "window", now, "completed", {})
    with pytest.raises(RuntimeError):
        _finish(a, "window", now, "failed", {})
    assert not _claim(a, "window", now + timedelta(days=2))
    a.close()
    b.close()


def test_staged_core_commit_is_atomic_and_fenced(tmp_path):
    from brain.cycle import CognitiveStimulus
    db = TursoDatabase(str(tmp_path / "atomic.sqlite"))
    inbox = TursoSensoryInbox(db)
    reservation = inbox.acquire_execution()
    item_id = inbox.enqueue(source_key="fixture", content="report", claim="claim")
    item = inbox.claim_next(reservation)
    before = TursoEventStore(db).read_all()
    staged = inbox.stage_cycle(reservation)
    result = CognitiveCycle(staged).process(CognitiveStimulus(
        content="report", source_id="fixture", claim="claim",
        metadata={"inbox_id": str(item_id), "claim_attempt": item["attempts"]}))
    assert TursoEventStore(db).read_all() == before
    with pytest.raises(SensoryClaimConflict):
        inbox.commit_staged_cycle((str(uuid4()), reservation[1]), item, result, staged)
    assert inbox.get_cycle(item_id) is None
    assert TursoEventStore(db).read_all() == before
    inbox.commit_staged_cycle(reservation, item, result, staged)
    assert inbox.get_cycle(item_id)["result"]["cycle_id"] == str(result.cycle_id)
    assert inbox.stats()["completed"] == 1
    assert len(TursoEventStore(db).read_all()) == len(before) + len(staged.events)
    with pytest.raises(SensoryClaimConflict):
        inbox.commit_staged_cycle(reservation, item, result, staged)
    inbox.release_execution(reservation)
    db.close()


@pytest.mark.parametrize("table", ["brain_events", "brain_event_type_counts", "brain_cognitive_cycle_journal"])
def test_staged_core_fault_rolls_back_entire_bundle(tmp_path, monkeypatch, table):
    path = str(tmp_path / "rollback.sqlite")
    monkeypatch.setenv("TURSO_DATABASE_URL", path)
    monkeypatch.delenv("BRAIN_TENANT_MODE", raising=False)
    api = SimpleNamespace()
    store = configure_api_module(api)
    api.heartbeat.auto_predict = False
    api.heartbeat._runner.auto_predict = False
    api.heartbeat.bootstrap_mind()
    item = api.heartbeat.perceive(content="report", claim="claim")
    db = store.db
    # Existing bootstrap and acceptance are separate committed stages.
    before = store.event_store.read_all()
    ids = db.fetchone("SELECT count(*) AS n FROM brain_event_ids")["n"]
    counts = db.fetchall("SELECT * FROM brain_event_type_counts ORDER BY event_type")
    db.execute(f"CREATE TRIGGER abort_bundle BEFORE INSERT ON {table} BEGIN SELECT RAISE(ABORT, 'fault injection'); END")
    db.commit()
    with pytest.raises(Exception, match="fault injection"):
        api.heartbeat.tick()
    db.close()
    db = TursoDatabase(path)
    inbox = TursoSensoryInbox(db)
    assert TursoEventStore(db).read_all() == before
    assert db.fetchone("SELECT count(*) AS n FROM brain_event_ids")["n"] == ids
    assert db.fetchall("SELECT * FROM brain_event_type_counts ORDER BY event_type") == counts
    assert inbox.get_cycle(item.id) is None
    assert inbox.stats()["failed"] == 1
    assert inbox.acquire_execution() is None
    db.close()


def test_staged_core_rejects_changed_history_but_allows_new_ingress(tmp_path):
    from brain.cycle import CognitiveStimulus
    from brain.events import BrainEvent
    path = str(tmp_path / "revision.sqlite")
    a, b = TursoDatabase(path), TursoDatabase(path)
    inbox = TursoSensoryInbox(a)
    reservation = inbox.acquire_execution()
    item_id = inbox.enqueue(source_key="fixture", content="report", claim="claim")
    item = inbox.claim_next(reservation)
    staged = inbox.stage_cycle(reservation)
    result = CognitiveCycle(staged).process(CognitiveStimulus(
        content="report", source_id="fixture", claim="claim",
        metadata={"inbox_id": str(item_id), "claim_attempt": item["attempts"]}))
    TursoSensoryInbox(b).enqueue(source_key="another", content="later", claim="later")
    TursoEventStore(b).append(BrainEvent("test.concurrent", "fixture", uuid4(), {}))
    with pytest.raises(SensoryClaimConflict, match="history changed"):
        inbox.commit_staged_cycle(reservation, item, result, staged)
    assert inbox.get_cycle(item_id) is None
    assert inbox.stats()["pending"] == 1
    assert not any(e.event_type == "cycle.completed" for e in TursoEventStore(a).read_all())
    a.close()
    b.close()


def test_process_termination_during_staged_commit_preserves_accepted_signal(tmp_path):
    import subprocess
    import sys

    path = str(tmp_path / "terminated.sqlite")
    db = TursoDatabase(path)
    inbox = TursoSensoryInbox(db)
    item_id = inbox.enqueue(source_key="fixture", content="report", claim="claim")
    before = TursoEventStore(db).read_all()
    ids = db.fetchone("SELECT count(*) AS n FROM brain_event_ids")["n"]
    db.close()

    script = """
import os
import sys
from brain.adapters.turso import TursoDatabase
from brain.adapters.turso_cognition import TursoSensoryInbox
from brain.cycle import CognitiveCycle, CognitiveStimulus
db = TursoDatabase(sys.argv[1])
inbox = TursoSensoryInbox(db)
owner = inbox.acquire_execution()
item = inbox.claim_next(owner)
staged = inbox.stage_cycle(owner)
result = CognitiveCycle(staged).process(CognitiveStimulus(
    content=item["content"], claim=item["claim"], source_id=item["source_key"],
    metadata={"inbox_id": str(item["id"]), "claim_attempt": item["attempts"]}))
db.connection.create_function("terminate_worker", 0, lambda: os._exit(91))
db.execute("CREATE TEMP TRIGGER kill_worker BEFORE INSERT ON brain_cognitive_cycle_journal "
           "BEGIN SELECT terminate_worker(); END")
inbox.commit_staged_cycle(owner, item, result, staged)
raise AssertionError("termination hook did not execute")
"""
    child = subprocess.run([sys.executable, "-c", script, path], timeout=30,
                           capture_output=True, text=True)
    assert child.returncode == 91, child.stderr
    db = TursoDatabase(path)
    inbox = TursoSensoryInbox(db)
    assert TursoEventStore(db).read_all() == before
    assert db.fetchone("SELECT count(*) AS n FROM brain_event_ids")["n"] == ids
    assert inbox.get_cycle(item_id) is None
    assert inbox.stats()["processing"] == 1
    assert inbox.execution_status()["held"]
    assert inbox.acquire_execution() is None
    db.close()


def test_staged_commit_allows_new_signal_without_invalidating_revision(tmp_path):
    from brain.cycle import CognitiveStimulus
    path = str(tmp_path / "concurrent-ingress.sqlite")
    a, b = TursoDatabase(path), TursoDatabase(path)
    inbox = TursoSensoryInbox(a)
    owner = inbox.acquire_execution()
    item_id = inbox.enqueue(source_key="fixture", content="report", claim="claim")
    item = inbox.claim_next(owner)
    staged = inbox.stage_cycle(owner)
    result = CognitiveCycle(staged).process(CognitiveStimulus(
        content="report", source_id="fixture", claim="claim",
        metadata={"inbox_id": str(item_id), "claim_attempt": item["attempts"]}))
    TursoSensoryInbox(b).enqueue(source_key="later", content="later", claim="later")
    inbox.commit_staged_cycle(owner, item, result, staged)
    inbox.release_execution(owner)
    assert inbox.stats()["completed"] == 1 and inbox.stats()["pending"] == 1
    assert inbox.get_cycle(item_id) is not None
    a.close()
    b.close()


@pytest.mark.parametrize("table", ["beliefs", "evidence", "belief_evidence"])
def test_staged_projection_failure_rolls_back_events_and_journal(tmp_path, table):
    from brain.cycle import CognitiveStimulus
    db = TursoDatabase(str(tmp_path / "projection-fault.sqlite"))
    inbox = TursoSensoryInbox(db)
    owner = inbox.acquire_execution()
    item_id = inbox.enqueue(source_key="fixture", content="report", claim="claim")
    item = inbox.claim_next(owner)
    staged = inbox.stage_cycle(owner)
    result = CognitiveCycle(staged).process(CognitiveStimulus(
        content="report", source_id="fixture", claim="claim",
        metadata={"inbox_id": str(item_id), "claim_attempt": item["attempts"]}))
    before = TursoEventStore(db).read_all()
    db.execute(f"CREATE TRIGGER fail_projection BEFORE INSERT ON {table} BEGIN SELECT RAISE(ABORT,'projection fault'); END")
    db.commit()
    with pytest.raises(Exception, match="projection fault"):
        inbox.commit_staged_cycle(owner, item, result, staged)
    assert TursoEventStore(db).read_all() == before
    assert inbox.get_cycle(item_id) is None
    assert inbox.stats()["processing"] == 1
    for name in ("beliefs", "evidence", "belief_evidence"):
        assert db.fetchone(f"SELECT count(*) AS n FROM {name}")["n"] == 0
    db.close()


def test_projection_persists_evidence_and_belief_links_across_restarts(tmp_path, monkeypatch):
    from brain.adapters.turso_brain_store import TursoBrainStore
    path = str(tmp_path / "projection.sqlite")
    monkeypatch.setenv("TURSO_DATABASE_URL", path)
    monkeypatch.delenv("BRAIN_TENANT_MODE", raising=False)
    api = SimpleNamespace()
    store = configure_api_module(api)
    api.heartbeat.auto_predict = False
    api.heartbeat._runner.auto_predict = False
    api.heartbeat.perceive(content="first", claim="claim", source_key="register", source_reliability=.8,
                           metadata={"evidence_origin_id": "register/1"})
    first = api.heartbeat.tick()["cycles"][0]
    target = UUID(first["belief_id"])
    store.db.close()
    api = SimpleNamespace()
    store = configure_api_module(api)
    assert target in store.beliefs
    assert store.beliefs[target].confidence == pytest.approx(.7)
    assert store.beliefs[target].supporting_evidence == {UUID(first["evidence_id"])}
    api.heartbeat.auto_predict = False
    api.heartbeat._runner.auto_predict = False
    api.heartbeat.perceive(content="copy", claim="same", source_key="copy", source_reliability=.8,
                           belief_id=target, metadata={"evidence_origin_id": "register/1"})
    second = api.heartbeat.tick()["cycles"][0]
    api.heartbeat.perceive(content="internal", claim="hypothesis", source_key="endogenous",
                           belief_id=target, metadata={"endogenous": True})
    third = api.heartbeat.tick()["cycles"][0]
    store.db.close()
    rebuilt = TursoBrainStore(path)
    belief = rebuilt.beliefs[target]
    assert belief.confidence == pytest.approx(.7)
    assert belief.supporting_evidence == {UUID(first["evidence_id"]), UUID(second["evidence_id"])}
    assert len(belief.evidence_fingerprints) == 1
    assert UUID(third["evidence_id"]) in rebuilt.evidence
    assert UUID(third["evidence_id"]) not in belief.supporting_evidence
    assert len(rebuilt.evidence) == 3
    replay = CognitiveCycle(rebuilt.event_store)
    replay.hydrate_beliefs(from_checkpoint=False)
    assert replay._belief_cache[target].supporting_evidence == belief.supporting_evidence
    rebuilt.close()


def test_staged_projection_rejects_out_of_band_row_change(tmp_path, monkeypatch):
    from brain.cycle import CognitiveStimulus
    path = str(tmp_path / "projection-conflict.sqlite")
    monkeypatch.setenv("TURSO_DATABASE_URL", path)
    monkeypatch.delenv("BRAIN_TENANT_MODE", raising=False)
    api = SimpleNamespace()
    store = configure_api_module(api)
    api.heartbeat.auto_predict = False
    api.heartbeat._runner.auto_predict = False
    api.heartbeat.perceive(content="first", claim="claim")
    target = UUID(api.heartbeat.tick()["cycles"][0]["belief_id"])
    inbox = api.heartbeat.inbox
    owner = inbox.acquire_execution()
    item_id = inbox.enqueue(source_key="fixture", content="next", claim="next")
    item = inbox.claim_next(owner)
    staged = inbox.stage_cycle(owner)
    cycle = CognitiveCycle(staged)
    cycle.hydrate_beliefs(from_checkpoint=False)
    result = cycle.process(CognitiveStimulus(content="next", source_id="fixture", claim="next",
        belief_id=target, metadata={"inbox_id": str(item_id), "claim_attempt": item["attempts"]}))
    other = TursoDatabase(path)
    other.execute("UPDATE beliefs SET confidence=.123 WHERE id=?", (str(target),))
    other.commit()
    before = store.event_store.read_all()
    with pytest.raises(SensoryClaimConflict, match="projection changed"):
        inbox.commit_staged_cycle(owner, item, result, staged)
    assert store.event_store.read_all() == before
    assert inbox.get_cycle(item_id) is None
    assert other.fetchone("SELECT confidence FROM beliefs WHERE id=?", (str(target),))["confidence"] == .123
    other.close()
    store.db.close()


def test_atomic_prediction_creation_rolls_back_and_retries(tmp_path):
    from datetime import timedelta
    from brain.adapters.turso_learning_store import TursoPredictionStore
    from brain.learning import LearningService
    from brain.prediction import Prediction

    db = TursoDatabase(str(tmp_path / "prediction.sqlite"))
    events = TursoEventStore(db)
    predictions = TursoPredictionStore(db)
    learning = LearningService(events, predictions=predictions)
    pred = Prediction(statement="forecast", expected_value=.5, confidence=.6, horizon=timedelta(hours=1))
    db.execute("CREATE TRIGGER fail_prediction_event BEFORE INSERT ON brain_events "
               "BEGIN SELECT RAISE(ABORT, 'prediction fault'); END")
    db.commit()
    with pytest.raises(Exception, match="prediction fault"):
        learning.create_prediction(pred)
    assert predictions.get(pred.id) is None
    assert events.read_all() == []
    assert db.fetchone("SELECT count(*) AS n FROM brain_event_ids")["n"] == 0
    db.execute("DROP TRIGGER fail_prediction_event")
    db.commit()
    learning.create_prediction(pred)
    learning.create_prediction(pred)
    assert len(events.read_all()) == 1
    assert predictions.get(pred.id).statement == "forecast"
    pred.statement = "conflicting forecast"
    with pytest.raises(ValueError, match="conflicts"):
        learning.create_prediction(pred)
    assert predictions.get(pred.id).statement == "forecast"
    assert len(events.read_all()) == 1
    db.close()


def test_atomic_prediction_creation_requires_shared_database(tmp_path):
    from datetime import timedelta
    from brain.adapters.turso_learning_store import TursoPredictionStore
    from brain.learning import LearningService
    from brain.prediction import Prediction
    a, b = TursoDatabase(str(tmp_path / "a.sqlite")), TursoDatabase(str(tmp_path / "b.sqlite"))
    pred = Prediction(statement="forecast", expected_value=.5, confidence=.6, horizon=timedelta(hours=1))
    with pytest.raises(ValueError, match="share a database"):
        LearningService(TursoEventStore(a), predictions=TursoPredictionStore(b)).create_prediction(pred)
    assert TursoEventStore(a).read_all() == []
    assert TursoPredictionStore(b).get(pred.id) is None
    a.close()
    b.close()

def test_keyed_acceptance_concurrent_retry_and_completed_receipt(tmp_path):
    from brain.sensory_inbox import SignalIdempotencyConflict
    path = str(tmp_path / "keyed.sqlite")
    a, b = TursoDatabase(path), TursoDatabase(path)
    first, second = TursoSensoryInbox(a), TursoSensoryInbox(b)
    key = uuid4()

    def submit(inbox):
        return inbox.enqueue_idempotent(idempotency_key=key, source_key="operator",
                                        content="report", claim="claim", payload={"b": 2, "a": 1})

    with ThreadPoolExecutor(max_workers=2) as pool:
        receipts = list(pool.map(submit, [first, second]))
    assert receipts[0].id == receipts[1].id
    assert all(r.status == "pending" for r in receipts)
    assert first.stats()["total"] == 1
    assert len(TursoEventStore(a).read_all()) == 1
    with pytest.raises(SignalIdempotencyConflict):
        second.enqueue_idempotent(idempotency_key=key, source_key="operator",
                                  content="changed", claim="claim", payload={"a": 1, "b": 2})
    first.complete_cycle(first.claim_next(), result())
    a.close()
    b.close()
    db = TursoDatabase(path)
    inbox = TursoSensoryInbox(db)
    receipt = inbox.enqueue_idempotent(idempotency_key=key, source_key="operator",
                                       content="report", claim="claim", payload={"a": 1, "b": 2})
    assert receipt.id == receipts[0].id and receipt.status == "completed"
    assert inbox.stats()["total"] == 1 and inbox.stats()["completed"] == 1
    assert sum(e.event_type == "signal.enqueued" for e in TursoEventStore(db).read_all()) == 1
    db.close()


def test_keyed_acceptance_audit_fault_rolls_back_key_mapping(tmp_path):
    db = TursoDatabase(str(tmp_path / "key-fault.sqlite"))
    inbox = TursoSensoryInbox(db)
    key = uuid4()
    db.execute("""CREATE TRIGGER reject_keyed_signal BEFORE INSERT ON brain_events
                  WHEN NEW.event_type='signal.enqueued'
                  BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END""")
    db.commit()
    with pytest.raises(Exception, match="fixture audit failure"):
        inbox.enqueue_idempotent(idempotency_key=key, source_key="operator", content="c", claim="x")
    assert inbox.stats()["total"] == 0
    assert db.fetchone("SELECT count(*) AS n FROM brain_signal_idempotency")["n"] == 0
    assert db.fetchone("SELECT count(*) AS n FROM brain_event_ids")["n"] == 0
    db.execute("DROP TRIGGER reject_keyed_signal")
    db.commit()
    assert inbox.enqueue_idempotent(idempotency_key=key, source_key="operator", content="c", claim="x").status == "pending"
    assert inbox.stats()["total"] == 1
    db.close()


def test_owned_queue_rejects_unfenced_and_stale_transitions(tmp_path):
    path = str(tmp_path / "fenced-queue.sqlite")
    a, b = TursoDatabase(path), TursoDatabase(path)
    first, second = TursoSensoryInbox(a), TursoSensoryInbox(b)
    previous = first.acquire_execution()
    first.release_execution(previous)
    owner = first.acquire_execution()
    item_id = second.enqueue(source_key="fixture", content="report", claim="claim")
    for token in (None, previous, (str(uuid4()), owner[1])):
        with pytest.raises(SensoryClaimConflict):
            second.claim_next(token)
    assert first.stats()["pending"] == 1
    item = first.claim_next(owner)
    assert item["id"] == item_id and item["attempts"] == 1
    with pytest.raises(SensoryClaimConflict):
        second.complete_cycle(item, result())
    for token in (None, previous):
        with pytest.raises(SensoryClaimConflict):
            second.fail_claim(item, "not authorized", token)
    assert first.stats()["processing"] == 1
    assert first.get_cycle(item_id) is None
    first.fail_claim(item, "authorized failure", owner)
    assert first.stats()["failed"] == 1
    assert second.acquire_execution() is None
    a.close()
    b.close()


def test_standalone_runner_cannot_bypass_owner_and_stages_core(tmp_path):
    path = str(tmp_path / "standalone.sqlite")
    a, b = TursoDatabase(path), TursoDatabase(path)
    first, second = TursoSensoryInbox(a), TursoSensoryInbox(b)
    owner = first.acquire_execution()
    item_id = first.enqueue(source_key="fixture", content="report", claim="claim")
    runner = ContinuousCognitionRunner(
        CognitiveCycle(TursoEventStore(b)), second,
        SimpleNamespace(save=lambda *args: None), auto_predict=False,
    )
    assert not runner.run_once()
    assert first.stats()["pending"] == 1
    first.release_execution(owner)
    assert runner.run_once()
    assert second.get_cycle(item_id) is not None
    assert second.stats()["completed"] == 1
    assert not second.execution_status()["held"]
    assert b.fetchone("SELECT count(*) AS n FROM beliefs")["n"] == 1
    a.close()
    b.close()


def test_prediction_creation_retry_survives_archive_compaction(tmp_path):
    from datetime import timedelta
    from brain.adapters.turso_learning_store import TursoPredictionStore
    from brain.domain import utcnow
    from brain.learning import LearningService
    from brain.prediction import Prediction

    db = TursoDatabase(str(tmp_path / "prediction-archive.sqlite"))
    events = TursoEventStore(db)
    predictions = TursoPredictionStore(db)
    learning = LearningService(events, predictions=predictions)
    pred = Prediction(statement="forecast", expected_value=.5, confidence=.6, horizon=timedelta(hours=1))
    learning.create_prediction(pred)
    original = events.read_all()
    assert events.compact_before(utcnow() + timedelta(seconds=1))["compacted"] == 1
    learning.create_prediction(pred)
    assert events.read_all() == original
    pred.statement = "different"
    with pytest.raises(ValueError, match="conflicts"):
        learning.create_prediction(pred)
    assert events.read_all() == original
    db.close()


@pytest.mark.parametrize("table", ["brain_events", "brain_event_type_counts"])
def test_expiration_fault_rolls_back_prediction_and_ledger(tmp_path, table):
    from datetime import timedelta
    from brain.adapters.turso_learning_store import TursoPredictionStore
    from brain.learning import LearningService
    from brain.prediction import Prediction, PredictionStatus

    db = TursoDatabase(str(tmp_path / "expiration.sqlite"))
    events = TursoEventStore(db)
    predictions = TursoPredictionStore(db)
    learning = LearningService(events, predictions=predictions)
    pred = Prediction(statement="forecast", expected_value=.5, confidence=.6, horizon=timedelta(hours=1))
    learning.create_prediction(pred)
    original = events.read_all()
    db.execute(f"CREATE TRIGGER expire_fault BEFORE INSERT ON {table} "
               "BEGIN SELECT RAISE(ABORT, 'expiration fault'); END")
    db.commit()
    with pytest.raises(Exception, match="expiration fault"):
        learning.expire_due_predictions(now=pred.resolve_by)
    assert predictions.get(pred.id).status is PredictionStatus.OPEN
    assert events.read_all() == original
    assert db.fetchone("SELECT count(*) AS n FROM brain_event_ids")["n"] == 1
    db.execute("DROP TRIGGER expire_fault")
    db.commit()
    assert len(learning.expire_due_predictions(now=pred.resolve_by)) == 1
    assert predictions.get(pred.id).status is PredictionStatus.EXPIRED
    assert len(learning.expire_due_predictions(now=pred.resolve_by)) == 0
    assert events.count_by_type(["prediction.expired"]) == {"prediction.expired": 1}
    db.close()


def test_expiration_compare_and_set_excludes_stale_concurrent_snapshot(tmp_path):
    from datetime import timedelta
    from brain.adapters.turso_learning_store import TursoPredictionStore
    from brain.learning import LearningService, _prediction_payload
    from brain.prediction import Prediction, PredictionEngine, PredictionStatus

    path = str(tmp_path / "expiration-race.sqlite")
    a, b = TursoDatabase(path), TursoDatabase(path)
    first, second = TursoPredictionStore(a), TursoPredictionStore(b)
    ea, eb = TursoEventStore(a), TursoEventStore(b)
    pred = Prediction(statement="forecast", expected_value=.5, confidence=.6, horizon=timedelta(hours=1))
    LearningService(ea, predictions=first).create_prediction(pred)
    snapshots = [first.get(pred.id), second.get(pred.id)]
    updated = [PredictionEngine().expire(p, now=pred.resolve_by) for p in snapshots]

    def expire(index):
        store, events = [(first, ea), (second, eb)][index]
        return store.expire_with_event(snapshots[index], updated[index], events,
                                       _prediction_payload(updated[index]))

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(expire, [0, 1]))
    assert sum(results) == 1
    assert second.get(pred.id).status is PredictionStatus.EXPIRED
    assert eb.count_by_type(["prediction.expired"]) == {"prediction.expired": 1}
    a.close()
    b.close()


def _learning_fixture(db):
    from datetime import timedelta
    from brain.adapters.turso_learning_store import (
        TursoAttributionStore, TursoEdgeStore, TursoPredictionStore, TursoSourceStore,
    )
    from brain.domain import Edge, Outcome
    from brain.learning import LearningService
    from brain.prediction import Prediction
    events = TursoEventStore(db)
    edges = TursoEdgeStore(db)
    service = LearningService(events, predictions=TursoPredictionStore(db), edges=edges,
                              attributions=TursoAttributionStore(db), sources=TursoSourceStore(db))
    edge = Edge(uuid4(), uuid4(), "supports")
    edges.upsert_edge(edge)
    db.execute("INSERT INTO sources(id,key) VALUES (?,?)", (str(uuid4()), "fixture"))
    db.commit()
    pred = Prediction("forecast", .5, .6, timedelta(hours=1), edge_ids=[edge.id], source_keys=["fixture"])
    service.create_prediction(pred)
    outcome = Outcome(uuid4(), 1.0, .0, 1.0, prediction_id=pred.id, source_keys=["fixture"])
    return service, edge, pred, outcome


@pytest.mark.parametrize("table", ["attribution_records", "brain_events", "brain_event_type_counts", "brain_learning_receipts"])
def test_learning_bundle_rolls_back_every_effect(tmp_path, table):
    from brain.prediction import PredictionStatus

    db = TursoDatabase(str(tmp_path / "learning-fault.sqlite"))
    svc, edge, pred, outcome = _learning_fixture(db)
    before = svc.event_store.read_all()
    errors = list(svc.attribution_engine._recent_errors)
    db.execute(f"CREATE TRIGGER learning_fault BEFORE INSERT ON {table} "
               "BEGIN SELECT RAISE(ABORT,'learning fault'); END")
    db.commit()
    with pytest.raises(Exception, match="learning fault"):
        svc.record_outcome(outcome)
    assert svc.predictions.get(pred.id).status is PredictionStatus.OPEN
    assert svc.edges.get_edge(edge.id) == edge
    assert db.fetchone("SELECT historical_utility FROM sources WHERE key='fixture'")["historical_utility"] == .5
    assert db.fetchone("SELECT count(*) AS n FROM attribution_records")["n"] == 0
    assert db.fetchone("SELECT count(*) AS n FROM brain_learning_receipts")["n"] == 0
    assert svc.event_store.read_all() == before
    assert list(svc.attribution_engine._recent_errors) == errors
    db.execute("DROP TRIGGER learning_fault")
    db.commit()
    assert svc.record_outcome(outcome).resolution is not None
    db.close()


def test_learning_receipt_reconciles_cold_retry_and_conflict(tmp_path):
    from dataclasses import replace
    from brain.adapters.turso_learning_store import (
        TursoAttributionStore, TursoEdgeStore, TursoPredictionStore, TursoSourceStore,
    )
    from brain.learning import LearningService

    path = str(tmp_path / "learning-retry.sqlite")
    db = TursoDatabase(path)
    svc, edge, pred, outcome = _learning_fixture(db)
    original = svc.record_outcome(outcome)
    before = svc.event_store.read_all()
    weight = svc.edges.get_edge(edge.id).weight
    db.close()
    db = TursoDatabase(path)
    svc = LearningService(TursoEventStore(db), predictions=TursoPredictionStore(db), edges=TursoEdgeStore(db),
                          attributions=TursoAttributionStore(db), sources=TursoSourceStore(db))
    assert svc.record_outcome(outcome) == original
    with pytest.raises(ValueError, match="identity conflicts"):
        svc.record_outcome(replace(outcome, value_created=.25))
    assert svc.event_store.read_all() == before
    assert svc.edges.get_edge(edge.id).weight == weight
    assert db.fetchone("SELECT count(*) AS n FROM brain_learning_receipts")["n"] == 1
    db.close()


def test_learning_refuses_concurrent_heartbeat_owner(tmp_path):
    db = TursoDatabase(str(tmp_path / "learning-owner.sqlite"))
    svc, edge, pred, outcome = _learning_fixture(db)
    inbox = TursoSensoryInbox(db)
    owner = inbox.acquire_execution()
    with pytest.raises(ValueError, match="ownership"):
        svc.record_outcome(outcome)
    assert db.fetchone("SELECT count(*) AS n FROM brain_learning_receipts")["n"] == 0
    inbox.release_execution(owner)
    assert svc.record_outcome(outcome).resolution is not None
    db.close()


def _reopen_learning(db):
    from brain.adapters.turso_learning_store import (
        TursoAttributionStore, TursoEdgeStore, TursoPredictionStore, TursoSourceStore,
    )
    from brain.learning import LearningService
    return LearningService(TursoEventStore(db), predictions=TursoPredictionStore(db),
                           edges=TursoEdgeStore(db), attributions=TursoAttributionStore(db),
                           sources=TursoSourceStore(db))


def _next_learning_outcome(service, edge_id, value):
    from datetime import timedelta
    from brain.domain import Outcome
    from brain.prediction import Prediction
    pred = Prediction("next forecast", .5, .6, timedelta(hours=1),
                      edge_ids=[edge_id], source_keys=["fixture"])
    service.create_prediction(pred)
    return Outcome(uuid4(), value, .0, 1.0, prediction_id=pred.id, source_keys=["fixture"])


def test_adaptation_reconstructs_across_restart_and_independent_workers(tmp_path):
    path = str(tmp_path / "adaptation.sqlite")
    db = TursoDatabase(path)
    svc, edge, pred, first = _learning_fixture(db)
    svc.record_outcome(first)
    other = TursoDatabase(path)
    worker = _reopen_learning(other)
    second = _next_learning_outcome(worker, edge.id, .5)
    worker.record_outcome(second)
    expected = worker.attribution_engine.effective_edge_learn_rate
    assert expected > worker.attribution_engine.base_edge_learn_rate
    assert list(worker.attribution_engine._recent_errors) == [.5, .0]
    db.close()
    other.close()
    db = TursoDatabase(path)
    svc = _reopen_learning(db)
    third = _next_learning_outcome(svc, edge.id, .75)
    result = svc.record_outcome(third)
    rows = db.fetchall("SELECT * FROM brain_learning_adaptation ORDER BY sequence")
    assert [row["sequence"] for row in rows] == [1, 2, 3]
    assert [row["prediction_error"] for row in rows] == [.5, .0, .25]
    assert rows[-1]["effective_rate"] == pytest.approx(expected)
    assert list(svc.attribution_engine._recent_errors) == [.5, .0, .25]
    assert svc.record_outcome(third) == result
    assert db.fetchone("SELECT count(*) AS n FROM brain_learning_adaptation")["n"] == 3
    db.close()


def test_adaptation_journal_fault_rolls_back_all_learning(tmp_path):
    from brain.prediction import PredictionStatus
    db = TursoDatabase(str(tmp_path / "adaptation-fault.sqlite"))
    svc, edge, pred, outcome = _learning_fixture(db)
    db.execute("CREATE TRIGGER adaptation_fault BEFORE INSERT ON brain_learning_adaptation "
               "BEGIN SELECT RAISE(ABORT,'adaptation fault'); END")
    db.commit()
    before = svc.event_store.read_all()
    with pytest.raises(Exception, match="adaptation fault"):
        svc.record_outcome(outcome)
    assert svc.event_store.read_all() == before
    assert svc.predictions.get(pred.id).status is PredictionStatus.OPEN
    assert svc.edges.get_edge(edge.id) == edge
    assert db.fetchone("SELECT count(*) AS n FROM brain_learning_receipts")["n"] == 0
    assert db.fetchone("SELECT count(*) AS n FROM brain_learning_adaptation")["n"] == 0
    assert list(svc.attribution_engine._recent_errors) == []
    db.close()


@pytest.mark.parametrize("damage", ["missing", "configuration", "rate"])
def test_adaptation_fails_closed_on_unreconciled_history(tmp_path, damage):
    db = TursoDatabase(str(tmp_path / "adaptation-gap.sqlite"))
    svc, edge, pred, first = _learning_fixture(db)
    svc.record_outcome(first)
    if damage == "missing":
        db.execute("DELETE FROM brain_learning_adaptation")
    elif damage == "configuration":
        db.execute("UPDATE brain_learning_adaptation SET configuration='{}'")
    else:
        db.execute("UPDATE brain_learning_adaptation SET effective_rate=9")
    db.commit()
    next_outcome = _next_learning_outcome(svc, edge.id, .75)
    before = svc.event_store.read_all()
    with pytest.raises(ValueError, match="adaptation"):
        svc.record_outcome(next_outcome)
    assert svc.event_store.read_all() == before
    assert db.fetchone("SELECT count(*) AS n FROM brain_learning_receipts")["n"] == 1
    db.close()


def test_legacy_prediction_resolution_blocks_unproven_adaptation_reset(tmp_path):
    from brain.events import BrainEvent
    db = TursoDatabase(str(tmp_path / "adaptation-legacy.sqlite"))
    svc, edge, pred, outcome = _learning_fixture(db)
    # Seed a pre-guard historical event through fixture-only SQL.
    historical = BrainEvent("prediction.resolved", "prediction", uuid4(),
                            {"outcome_id": str(uuid4()), "error": .25})
    values = TursoEventStore._event_values(historical)
    db.execute("INSERT INTO brain_event_ids(id,occurred_at) VALUES (?,?)", (values[0], values[7]))
    db.execute("INSERT INTO brain_events(id,event_type,aggregate_type,aggregate_id,causation_id,correlation_id,payload,occurred_at) VALUES (?,?,?,?,?,?,?,?)", values)
    db.execute("INSERT INTO brain_event_type_counts(event_type,event_count) VALUES (?,1)", (historical.event_type,))
    db.commit()
    before = svc.event_store.read_all()
    with pytest.raises(ValueError, match="historical resolution"):
        svc.record_outcome(outcome)
    assert svc.event_store.read_all() == before
    assert db.fetchone("SELECT count(*) AS n FROM brain_learning_receipts")["n"] == 0
    db.close()


@pytest.mark.parametrize("damage", ["error", "missing_event", "duplicate_event", "receipt_attribution", "canonical_error"])
def test_learning_evidence_mismatch_prevents_further_adaptation(tmp_path, damage):
    import json

    db = TursoDatabase(str(tmp_path / "learning-evidence.sqlite"))
    svc, edge, pred, outcome = _learning_fixture(db)
    svc.record_outcome(outcome)
    if damage == "error":
        db.execute("UPDATE brain_learning_adaptation SET prediction_error=.125")
    elif damage in ("missing_event", "duplicate_event"):
        row = db.fetchone("SELECT event_ids FROM brain_learning_receipts")
        ids = json.loads(row["event_ids"])
        ids = ids[:-1] if damage == "missing_event" else ids + [ids[0]]
        db.execute("UPDATE brain_learning_receipts SET event_ids=?", (json.dumps(ids),))
    elif damage == "receipt_attribution":
        row = db.fetchone("SELECT result FROM brain_learning_receipts")
        result = json.loads(row["result"])
        result["attribution"]["reward_score"] += .125
        db.execute("UPDATE brain_learning_receipts SET result=?", (json.dumps(result),))
    else:
        row = db.fetchone("SELECT id,payload FROM brain_events WHERE event_type='prediction.resolved'")
        payload = json.loads(row["payload"])
        payload["error"] = .125
        db.execute("UPDATE brain_events SET payload=? WHERE id=?", (json.dumps(payload), row["id"]))
    db.commit()
    subsequent = _next_learning_outcome(svc, edge.id, .75)
    before = svc.event_store.read_all()
    with pytest.raises(ValueError, match="learning evidence|adaptation error"):
        svc.record_outcome(subsequent)
    assert svc.event_store.read_all() == before
    assert db.fetchone("SELECT count(*) AS n FROM brain_learning_receipts")["n"] == 1
    db.close()


def test_learning_retry_reconciles_archived_evidence_and_rejects_tampered_receipt(tmp_path):
    import json
    from datetime import timedelta
    from brain.domain import utcnow

    db = TursoDatabase(str(tmp_path / "learning-archive-evidence.sqlite"))
    svc, edge, pred, outcome = _learning_fixture(db)
    original = svc.record_outcome(outcome)
    svc.event_store.compact_before(utcnow() + timedelta(seconds=1))
    before = svc.event_store.read_all()
    assert svc.record_outcome(outcome) == original
    row = db.fetchone("SELECT result FROM brain_learning_receipts")
    result = json.loads(row["result"])
    result["attribution"]["reward_score"] += .125
    db.execute("UPDATE brain_learning_receipts SET result=?", (json.dumps(result),))
    db.commit()
    with pytest.raises(ValueError, match="learning evidence"):
        svc.record_outcome(outcome)
    assert svc.event_store.read_all() == before
    db.close()


def test_prediction_creation_requires_exact_active_owner(tmp_path):
    from datetime import timedelta
    from brain.adapters.turso_learning_store import TursoPredictionStore
    from brain.learning import LearningService
    from brain.prediction import Prediction
    path = str(tmp_path / "prediction-owner.sqlite")
    a, b = TursoDatabase(path), TursoDatabase(path)
    inbox = TursoSensoryInbox(a)
    old = inbox.acquire_execution()
    inbox.release_execution(old)
    owner = inbox.acquire_execution()
    svc = LearningService(TursoEventStore(b), predictions=TursoPredictionStore(b))
    pred = Prediction("owned forecast", .5, .6, timedelta(hours=1))
    for token in (None, old, (str(uuid4()), owner[1])):
        with pytest.raises(ValueError, match="ownership"):
            svc.create_prediction(pred, reservation=token)
    assert svc.predictions.get(pred.id) is None
    assert svc.event_store.read_all() == []
    svc.create_prediction(pred, reservation=owner)
    assert svc.predictions.get(pred.id) == pred
    assert svc.event_store.count_by_type(["prediction.created"]) == {"prediction.created": 1}
    inbox.release_execution(owner)
    with pytest.raises(ValueError, match="ownership"):
        svc.create_prediction(pred, reservation=owner)
    svc.create_prediction(pred)
    a.close()
    b.close()


def test_prediction_expiration_cannot_bypass_owner(tmp_path):
    from brain.prediction import PredictionStatus
    db = TursoDatabase(str(tmp_path / "expiration-owner.sqlite"))
    svc, edge, pred, outcome = _learning_fixture(db)
    inbox = TursoSensoryInbox(db)
    owner = inbox.acquire_execution()
    before = svc.event_store.read_all()
    with pytest.raises(ValueError, match="ownership"):
        svc.expire_due_predictions(now=pred.resolve_by)
    assert svc.predictions.get(pred.id).status is PredictionStatus.OPEN
    assert svc.event_store.read_all() == before
    inbox.release_execution(owner)
    assert len(svc.expire_due_predictions(now=pred.resolve_by)) == 1
    db.close()


def test_direct_prediction_save_cannot_reopen_or_create_unaudited_record(tmp_path):
    from dataclasses import replace
    from brain.prediction import PredictionStatus
    db = TursoDatabase(str(tmp_path / "prediction-direct.sqlite"))
    svc, edge, pred, outcome = _learning_fixture(db)
    svc.predictions.save(pred)
    for changed in (replace(pred, id=uuid4()), replace(pred, statement="changed"),
                    replace(pred, status=PredictionStatus.RESOLVED)):
        with pytest.raises(ValueError, match="audited lifecycle"):
            svc.predictions.save(changed)
    assert svc.predictions.get(pred.id) == pred
    svc.expire_due_predictions(now=pred.resolve_by)
    before = svc.event_store.read_all()
    with pytest.raises(ValueError, match="audited lifecycle"):
        svc.predictions.save(pred)
    assert svc.predictions.get(pred.id).status is PredictionStatus.EXPIRED
    assert svc.event_store.read_all() == before
    db.close()


def test_owned_heartbeat_still_emits_canonical_predictions(tmp_path):
    from brain.adapters.turso_learning_store import TursoPredictionStore
    from brain.heartbeat import HeartbeatService
    from brain.learning import LearningService
    db = TursoDatabase(str(tmp_path / "owned-prediction-heartbeat.sqlite"))
    events = TursoEventStore(db)
    svc = LearningService(events, predictions=TursoPredictionStore(db))
    inbox = TursoSensoryInbox(db)
    heartbeat = HeartbeatService(event_store=events, learning=svc, inbox=inbox, auto_predict=True)
    inbox.enqueue(source_key="fixture", content="report", claim="claim")
    result = heartbeat.tick()
    assert result["processed_this_call"] == 1
    assert not inbox.execution_status()["held"]
    predictions = svc.predictions.list_open()
    assert predictions
    assert events.count_by_type(["prediction.created"])["prediction.created"] == len(predictions)
    db.close()


def test_learning_graph_full_transition_preserves_evidence_and_replays(tmp_path):
    from brain.adapters.turso_brain_store import TursoBrainStore
    from brain.domain import utcnow
    from datetime import timedelta
    from brain.projections import default_projection_engine

    db = TursoDatabase(str(tmp_path / "graph-learning.sqlite"))
    svc, edge, pred, outcome = _learning_fixture(db)
    store = TursoBrainStore(db=db)
    before = store.graph_edge_revision(edge.id)
    result = svc.record_outcome(outcome)
    after = store.graph_edge_revision(edge.id)
    assert after["current"]["weight"] > before["current"]["weight"]
    assert after["current"]["confidence"] == before["current"]["confidence"]
    assert after["current"]["evidence_ids"] == before["current"]["evidence_ids"]
    assert result.updated_edges[0].evidence_ids == edge.evidence_ids
    events = [e for e in store.read_all() if e.event_type == "graph.edge_learned.v1"]
    assert len(events) == 1
    assert events[0].payload["outcome_id"] == str(outcome.id)
    assert events[0].payload["previous"] == before["current"]
    assert events[0].payload["current"] == after["current"]
    assert events[0].payload["knowledge_status"] == "utility_adjustment_not_factual_verification"
    assert db.fetchone("SELECT count(*) AS n FROM rewire_events")["n"] == 1
    assert default_projection_engine().replay(store.read_all())["edges"][str(edge.id)] == after["current"]
    store.event_store.compact_before(utcnow() + timedelta(seconds=1))
    assert svc.record_outcome(outcome) == result
    assert store.graph_edge_revision(edge.id) == after
    db.close()


def test_learning_graph_rewire_failure_rolls_back_whole_outcome(tmp_path):
    from brain.prediction import PredictionStatus
    db = TursoDatabase(str(tmp_path / "graph-rewire-fault.sqlite"))
    svc, edge, pred, outcome = _learning_fixture(db)
    before = svc.event_store.read_all()
    db.execute("CREATE TRIGGER reject_rewire BEFORE INSERT ON rewire_events "
               "BEGIN SELECT RAISE(ABORT,'rewire fault'); END")
    db.commit()
    with pytest.raises(Exception, match="rewire fault"):
        svc.record_outcome(outcome)
    assert svc.edges.get_edge(edge.id) == edge
    assert svc.predictions.get(pred.id).status is PredictionStatus.OPEN
    assert svc.event_store.read_all() == before
    assert db.fetchone("SELECT count(*) AS n FROM brain_learning_receipts")["n"] == 0
    db.close()


def test_legacy_graph_adapters_share_audited_creation_and_reject_bypass(tmp_path):
    from dataclasses import replace
    from brain.adapters.turso_brain_store import TursoBrainStore
    from brain.adapters.turso_learning_store import TursoEdgeStore
    from brain.domain import Edge
    db = TursoDatabase(str(tmp_path / "graph-legacy.sqlite"))
    store = TursoBrainStore(db=db)
    legacy = TursoEdgeStore(db)
    edge = Edge(uuid4(), uuid4(), "supports")
    legacy.upsert_edge(edge)
    before = store.read_all()
    store.upsert_edge(edge)
    assert store.read_all() == before
    for adapter in (legacy, store):
        with pytest.raises(ValueError, match="identity conflicts"):
            adapter.upsert_edge(replace(edge, weight=.2))
    with pytest.raises(ValueError, match="audited graph"):
        legacy.delete_edge(edge.id)
    assert legacy.get_edge(edge.id) == edge
    assert len(before) == 1
    assert before[0].payload["actor_scope"] == "legacy_adapter"
    db.close()


def test_learning_rejects_graph_projection_divergence(tmp_path):
    db = TursoDatabase(str(tmp_path / "graph-divergence.sqlite"))
    svc, edge, pred, outcome = _learning_fixture(db)
    db.execute("UPDATE graph_edges SET weight=.9")
    db.commit()
    before = svc.event_store.read_all()
    with pytest.raises(ValueError, match="diverges"):
        svc.record_outcome(outcome)
    assert svc.event_store.read_all() == before
    assert db.fetchone("SELECT count(*) AS n FROM brain_learning_receipts")["n"] == 0
    db.close()


def test_pruned_graph_identity_survives_restart_and_blocks_reuse(tmp_path):
    from dataclasses import replace
    from datetime import timedelta
    from brain.adapters.turso_brain_store import TursoBrainStore
    from brain.domain import Outcome, utcnow
    from brain.projections import default_projection_engine

    path = str(tmp_path / "graph-tombstone.sqlite")
    db = TursoDatabase(path)
    svc, edge, pred, outcome = _learning_fixture(db)
    store = TursoBrainStore(db=db)
    initial = store.graph_edge_revision(edge.id)
    low = store.assert_graph_edge(replace(edge, weight=.01), operation_id=uuid4(),
                                  expected_revision=initial["revision"])
    negative = Outcome(uuid4(), -1.0, 1.0, 0.0, legal_risk=1.0, edge_ids=[edge.id])
    result = svc.record_outcome(negative)
    assert edge.id in result.pruned_edge_ids
    tombstone = store.graph_edge_revision(edge.id)
    assert tombstone["retired"] and tombstone["current"] is None
    assert tombstone["revision_number"] == low["revision_number"] + 1
    assert tombstone["revision"] != low["revision"]
    assert edge.id not in [x.id for x in svc.edges.list_edges()]
    store.event_store.compact_before(utcnow() + timedelta(seconds=1))
    db.close()
    db = TursoDatabase(path)
    store = TursoBrainStore(db=db)
    assert store.graph_edge_revision(edge.id) == tombstone
    before = store.read_all()
    for token in (None, low["revision"], tombstone["revision"]):
        with pytest.raises(ValueError, match="retired graph identity"):
            store.assert_graph_edge(edge, operation_id=uuid4(), expected_revision=token)
    assert store.read_all() == before
    projection = default_projection_engine().replay(before)
    assert str(edge.id) not in projection["edges"]
    assert projection["pruned_graph_edges"][str(edge.id)]["revision"] == tombstone["revision"]
    assert _reopen_learning(db).record_outcome(negative) == result
    db.close()


def test_prune_head_failure_rolls_back_graph_and_outcome(tmp_path):
    from dataclasses import replace
    from brain.adapters.turso_brain_store import TursoBrainStore
    from brain.domain import Outcome
    db = TursoDatabase(str(tmp_path / "graph-prune-head-fault.sqlite"))
    svc, edge, pred, outcome = _learning_fixture(db)
    store = TursoBrainStore(db=db)
    initial = store.graph_edge_revision(edge.id)
    store.assert_graph_edge(replace(edge, weight=.01), operation_id=uuid4(),
                            expected_revision=initial["revision"])
    before = store.graph_edge_revision(edge.id)
    history = store.read_all()
    db.execute("CREATE TRIGGER fail_graph_head BEFORE UPDATE ON brain_graph_edge_identity "
               "BEGIN SELECT RAISE(ABORT,'head fault'); END")
    db.commit()
    with pytest.raises(Exception, match="head fault"):
        svc.record_outcome(Outcome(uuid4(), -1.0, 1.0, 0.0, legal_risk=1.0, edge_ids=[edge.id]))
    assert store.graph_edge_revision(edge.id) == before
    assert store.read_all() == history
    assert db.fetchone("SELECT count(*) AS n FROM brain_learning_receipts")["n"] == 0
    assert db.fetchone("SELECT count(*) AS n FROM rewire_events")["n"] == 0
    db.close()


@pytest.mark.parametrize("kind", [
    "graph.edge_asserted.v1", "graph.edge_learned.v1", "prediction.resolved",
    "outcome.recorded", "learning.attribution_recorded", "unregistered.event",
])
def test_owned_staged_cycle_cannot_borrow_authority_for_other_event_contracts(tmp_path, kind):
    from brain.cycle import CognitiveStimulus
    from brain.events import BrainEvent

    db = TursoDatabase(str(tmp_path / "stage-authority.sqlite"))
    try:
        inbox = TursoSensoryInbox(db)
        owner = inbox.acquire_execution()
        item_id = inbox.enqueue(source_key="fixture", content="report", claim="claim")
        item = inbox.claim_next(owner)
        staged = inbox.stage_cycle(owner)
        result = CognitiveCycle(staged).process(CognitiveStimulus(
            content="report", source_id="fixture", claim="claim",
            metadata={"inbox_id": str(item_id), "claim_attempt": item["attempts"]}))
        before = TursoEventStore(db).read_all()
        forged = BrainEvent(kind, "edge", uuid4(), {}, correlation_id=result.cycle_id)
        staged.events.append(forged)
        result.event_ids.append(forged.id)
        with pytest.raises(SensoryClaimConflict, match="outside authorized core"):
            inbox.commit_staged_cycle(owner, item, result, staged)
        assert TursoEventStore(db).read_all() == before
        assert inbox.get_cycle(item_id) is None
        assert inbox.stats()["processing"] == 1
        staged.events.pop()
        result.event_ids.pop()
        inbox.commit_staged_cycle(owner, item, result, staged)
        assert inbox.get_cycle(item_id) is not None
        inbox.release_execution(owner)
    finally:
        db.close()


def test_core_helper_event_inventory_allows_real_cycle_and_rejects_wrong_aggregate(tmp_path):
    from dataclasses import replace
    from brain.cycle import CognitiveStimulus
    from brain.adapters.turso_cognition import CORE_CYCLE_EVENT_TYPES

    db = TursoDatabase(str(tmp_path / "helper-authority.sqlite"))
    try:
        inbox = TursoSensoryInbox(db)
        owner = inbox.acquire_execution()
        item_id = inbox.enqueue(source_key="fixture", content="report", claim="claim")
        item = inbox.claim_next(owner)
        staged = inbox.stage_cycle(owner)
        result = CognitiveCycle(staged).process(CognitiveStimulus(
            content="report", source_id="fixture", claim="claim",
            metadata={"inbox_id": str(item_id), "claim_attempt": item["attempts"]}))
        kinds = {e.event_type for e in staged.events}
        assert {"perception.encoded", "affect.appraised", "hedonic.outcome_registered",
                "theory_of_mind.belief_attributed"} <= kinds <= CORE_CYCLE_EVENT_TYPES
        before = TursoEventStore(db).read_all()
        index = next(i for i, e in enumerate(staged.events) if e.event_type == "perception.encoded")
        original = staged.events[index]
        for forged, message in (
            (replace(original, correlation_id=uuid4()), "correlation mismatch"),
            (replace(original, aggregate_id=uuid4()), "aggregate mismatch"),
            (replace(original, aggregate_type="belief"), "aggregate mismatch"),
        ):
            staged.events[index] = forged
            with pytest.raises(SensoryClaimConflict, match=message):
                inbox.commit_staged_cycle(owner, item, result, staged)
            assert TursoEventStore(db).read_all() == before
            assert inbox.get_cycle(item_id) is None
            assert inbox.stats()["processing"] == 1
        staged.events[index] = original
        inbox.commit_staged_cycle(owner, item, result, staged)
        assert inbox.get_cycle(item_id) is not None
        inbox.release_execution(owner)
    finally:
        db.close()


@pytest.mark.parametrize("table", ["beliefs", "brain_event_ids", "brain_events", "brain_event_type_counts"])
def test_foundational_bootstrap_is_atomic_and_retry_safe(tmp_path, table):
    from brain.endogenous import seed_foundational_beliefs

    db = TursoDatabase(str(tmp_path / "bootstrap-fault.sqlite"))
    try:
        inbox = TursoSensoryInbox(db)
        db.execute(f"CREATE TRIGGER bootstrap_fault BEFORE INSERT ON {table} "
                   "BEGIN SELECT RAISE(ABORT,'bootstrap fault'); END")
        db.commit()
        with pytest.raises(Exception, match="bootstrap fault"):
            inbox.bootstrap_foundations()
        for name in ("beliefs", "brain_event_ids", "brain_events", "brain_event_type_counts"):
            assert db.fetchone(f"SELECT count(*) AS n FROM {name}")["n"] == 0
        db.execute("DROP TRIGGER bootstrap_fault")
        db.commit()
        expected = len(seed_foundational_beliefs())
        assert inbox.bootstrap_foundations() == expected
        before = TursoEventStore(db).read_all()
        assert inbox.bootstrap_foundations() == 0
        assert TursoEventStore(db).read_all() == before
        assert len(before) == expected
        assert all(e.payload["independent_evidence_eligible"] is False for e in before)
        assert db.fetchone("SELECT count(*) AS n FROM beliefs")["n"] == expected
    finally:
        db.close()


def test_foundational_bootstrap_requires_exact_owner_and_survives_restart(tmp_path):
    from brain.events import BrainEvent

    path = str(tmp_path / "bootstrap-owner.sqlite")
    db = TursoDatabase(path)
    inbox = TursoSensoryInbox(db)
    owner = inbox.acquire_execution()
    assert owner is not None
    with pytest.raises(SensoryClaimConflict, match="owner"):
        inbox.bootstrap_foundations()
    with pytest.raises(SensoryClaimConflict, match="owner"):
        inbox.bootstrap_foundations((str(uuid4()), owner[1]))
    assert inbox.bootstrap_foundations(owner) > 0
    history = TursoEventStore(db).read_all()
    with pytest.raises(ValueError, match="authorized bootstrap transaction"):
        TursoEventStore(db).append(BrainEvent("belief.seeded", "belief", uuid4(), {}))
    inbox.release_execution(owner)
    db.close()
    db = TursoDatabase(path)
    try:
        inbox = TursoSensoryInbox(db)
        assert inbox.bootstrap_foundations() == 0
        assert TursoEventStore(db).read_all() == history
    finally:
        db.close()


def test_concurrent_foundational_bootstraps_do_not_duplicate_seeds(tmp_path):
    from brain.endogenous import seed_foundational_beliefs
    path = str(tmp_path / "bootstrap-concurrent.sqlite")
    first, second = TursoDatabase(path), TursoDatabase(path)
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda db: TursoSensoryInbox(db).bootstrap_foundations(),
                                    [first, second]))
        expected = len(seed_foundational_beliefs())
        assert sorted(results) == [0, expected]
        assert len(TursoEventStore(first).read_all()) == expected
        assert first.fetchone("SELECT count(*) AS n FROM beliefs")["n"] == expected
    finally:
        first.close()
        second.close()


def test_foundational_bootstrap_preserves_legacy_seed_identity(tmp_path):
    from brain.endogenous import seed_foundational_beliefs
    from brain.events import BrainEvent

    db = TursoDatabase(str(tmp_path / "bootstrap-legacy.sqlite"))
    try:
        old = seed_foundational_beliefs()[0]
        historical = BrainEvent("belief.seeded", "belief", old.id, {
            "statement": old.statement, "confidence": old.confidence,
            "state": str(old.state), "unknowns": list(old.unknowns),
            "source": "endogenous_bootstrap",
        })
        # Historical fixture only: represent a seed from the pre-guard runtime.
        values = TursoEventStore._event_values(historical)
        db.execute("INSERT INTO brain_event_ids(id,occurred_at) VALUES (?,?)", (values[0], values[7]))
        db.execute("INSERT INTO brain_events(id,event_type,aggregate_type,aggregate_id,causation_id,correlation_id,payload,occurred_at) VALUES (?,?,?,?,?,?,?,?)", values)
        db.execute("INSERT INTO brain_event_type_counts(event_type,event_count) VALUES (?,1)", (historical.event_type,))
        db.commit()
        inbox = TursoSensoryInbox(db)
        assert inbox.bootstrap_foundations() == len(seed_foundational_beliefs()) - 1
        history = TursoEventStore(db).read_all()
        matches = [e for e in history if e.payload["statement"] == old.statement]
        assert matches == [historical]
        assert db.fetchone("SELECT id FROM beliefs WHERE id=?", (str(old.id),)) is None
        assert inbox.bootstrap_foundations() == 0
    finally:
        db.close()


@pytest.mark.parametrize("fault_table", ["predictions", "brain_events", "brain_cognitive_cycle_journal"])
def test_atomic_cycle_forecast_fault_rolls_back_core_and_forecast(tmp_path, fault_table):
    from brain.adapters.turso_learning_store import TursoPredictionStore
    from brain.cycle import CognitiveStimulus
    from brain.learning import LearningService

    db = TursoDatabase(str(tmp_path / "cycle-forecast-fault.sqlite"))
    try:
        inbox = TursoSensoryInbox(db)
        ledger = TursoEventStore(db)
        service = LearningService(ledger, predictions=TursoPredictionStore(db))
        owner = inbox.acquire_execution()
        item_id = inbox.enqueue(source_key="fixture", content="report", claim="claim")
        item = inbox.claim_next(owner)
        staged = inbox.stage_cycle(owner)
        result = CognitiveCycle(staged).process(CognitiveStimulus(
            content="report", source_id="fixture", claim="claim",
            metadata={"inbox_id": str(item_id), "claim_attempt": item["attempts"]}))
        before = ledger.read_all()
        original_ids = list(result.event_ids)
        condition = " WHEN NEW.event_type='prediction.created'" if fault_table == "brain_events" else ""
        db.execute(f"CREATE TRIGGER forecast_fault BEFORE INSERT ON {fault_table}{condition} "
                   "BEGIN SELECT RAISE(ABORT,'forecast fault'); END")
        db.commit()
        with pytest.raises(Exception, match="forecast fault"):
            inbox.commit_staged_cycle(owner, item, result, staged, prediction_service=service)
        assert ledger.read_all() == before
        assert result.event_ids == original_ids and result.prediction_ids == []
        assert inbox.get_cycle(item_id) is None and inbox.stats()["processing"] == 1
        for table in ("beliefs", "evidence", "predictions", "brain_cognitive_cycle_journal"):
            assert db.fetchone(f"SELECT count(*) AS n FROM {table}")["n"] == 0
        db.execute("DROP TRIGGER forecast_fault")
        db.commit()
        inbox.commit_staged_cycle(owner, item, result, staged, prediction_service=service)
        assert len(result.prediction_ids) == 1
        inbox.release_execution(owner)
    finally:
        db.close()


def test_atomic_cycle_forecast_survives_cold_restart_and_links_receipt(tmp_path):
    from brain.adapters.turso_learning_store import TursoPredictionStore
    from brain.cycle import CognitiveStimulus
    from brain.learning import LearningService
    from uuid import NAMESPACE_URL, uuid5

    path = str(tmp_path / "cycle-forecast-restart.sqlite")
    db = TursoDatabase(path)
    inbox = TursoSensoryInbox(db)
    ledger = TursoEventStore(db)
    owner = inbox.acquire_execution()
    item_id = inbox.enqueue(source_key="fixture", content="report", claim="claim")
    item = inbox.claim_next(owner)
    staged = inbox.stage_cycle(owner)
    result = CognitiveCycle(staged).process(CognitiveStimulus(
        content="report", source_id="fixture", claim="claim",
        metadata={"inbox_id": str(item_id), "claim_attempt": item["attempts"]}))
    service = LearningService(ledger, predictions=TursoPredictionStore(db))
    inbox.commit_staged_cycle(owner, item, result, staged, prediction_service=service)
    expected = uuid5(NAMESPACE_URL, f"brain:cycle-forecast:v1:{result.cycle_id}")
    assert result.prediction_ids == [expected]
    inbox.release_execution(owner)
    db.close()
    db = TursoDatabase(path)
    try:
        inbox = TursoSensoryInbox(db)
        ledger = TursoEventStore(db)
        receipt = inbox.get_cycle(item_id)["result"]
        assert receipt["prediction_ids"] == [str(expected)]
        predictions = TursoPredictionStore(db).list_open()
        assert len(predictions) == 1 and predictions[0].id == expected
        assert predictions[0].belief_id == result.belief_id
        assert predictions[0].metadata["cycle_id"] == str(result.cycle_id)
        events = ledger.read_all()
        forecast = next(e for e in events if e.event_type == "prediction.created")
        completion = next(e for e in events if e.event_type == "cycle.completed")
        assert str(forecast.id) in receipt["event_ids"]
        assert completion.payload["prediction_ids"] == [str(expected)]
        assert inbox.stats()["completed"] == 1
    finally:
        db.close()


def test_execution_observation_preserves_claim_facts_across_connections(tmp_path):
    path = str(tmp_path / "execution.sqlite")
    db = TursoDatabase(path)
    other = TursoDatabase(path)
    try:
        writer, reader = TursoSensoryInbox(db), TursoSensoryInbox(other)
        assert reader.observe_execution()["held"] is False
        item_id = writer.enqueue(source_key="fixture", content="private stimulus", claim="private claim")
        reservation = writer.acquire_execution()
        assert reservation is not None
        item = writer.claim_next(reservation)
        observed = reader.observe_execution()
        assert observed["held"] is True
        assert observed["generation"] == reservation[1]
        assert observed["items"] == [{"id": str(item_id), "status": "processing",
                                       "attempts": 1, "claimed_at": item["claimed_at"]}]
        assert reservation[0] not in str(observed)
        assert "private" not in str(observed)
        writer.fail_claim(item, "private error", reservation)
        failed = reader.observe_execution()
        assert failed["items"][0]["status"] == "failed"
        assert "private" not in str(failed)
    finally:
        other.close()
        db.close()


def test_progress_is_fenced_durable_and_freshness_is_not_ownership(tmp_path):
    path = str(tmp_path / "progress.sqlite")
    writer_db, reader_db = TursoDatabase(path), TursoDatabase(path)
    try:
        writer, reader = TursoSensoryInbox(writer_db), TursoSensoryInbox(reader_db)
        owner = writer.acquire_execution()
        assert owner is not None
        reserved = reader.observe_execution()["progress"]
        assert reserved["sequence"] == 1 and reserved["phase"] == "reserved"
        assert reserved["state"] == "recent_checkpoint"
        with pytest.raises(SensoryClaimConflict):
            writer.report_progress((str(uuid4()), owner[1]), "computing")
        writer.report_progress(owner, "checking_queue")
        assert reader.observe_execution()["progress"]["sequence"] == 2
        writer_db.execute("UPDATE brain_execution_progress SET recorded_at='2000-01-01T00:00:00Z' WHERE generation=? AND sequence=2", (owner[1],))
        writer_db.commit()
        stale = reader.observe_execution()
        assert stale["held"] and stale["progress"]["state"] == "stale_checkpoint"
        assert writer.acquire_execution() is None
        writer.release_execution(owner)
        assert reader.observe_execution()["progress"]["state"] == "released"
        with pytest.raises(SensoryClaimConflict):
            writer.report_progress(owner, "computing")
        next_owner = writer.acquire_execution()
        assert next_owner[1] == owner[1] + 1
        assert reader.observe_execution()["progress"]["sequence"] == 1
        assert reader_db.fetchone("SELECT count(*) AS n FROM brain_execution_progress WHERE generation=?", (owner[1],))["n"] == 3
        writer.release_execution(next_owner)
    finally:
        reader_db.close()
        writer_db.close()


def test_real_heartbeat_records_staged_and_committed_checkpoints(tmp_path, monkeypatch):
    monkeypatch.setenv("TURSO_DATABASE_URL", str(tmp_path / "progress-runtime.sqlite"))
    monkeypatch.delenv("BRAIN_TENANT_MODE", raising=False)
    api = SimpleNamespace()
    store = configure_api_module(api)
    api.heartbeat.auto_predict = False
    api.heartbeat.perceive(content="fixture observation", claim="fixture claim", source_key="fixture")
    result = api.heartbeat.tick()
    assert result["processed_this_call"] == 1
    rows = store.event_store.db.fetchall("SELECT phase,cycle_id FROM brain_execution_progress ORDER BY generation,sequence")
    phases = [row["phase"] for row in rows]
    assert phases[0] == "reserved" and phases[-1] == "released"
    assert phases.index("observation.received") < phases.index("cycle.completed") < phases.index("committed")
    assert next(row["cycle_id"] for row in rows if row["phase"] == "committed") == result["cycles"][0]["cycle_id"]
    store.event_store.db.close()


def test_deferred_learning_accepts_while_owned_and_recovers_after_restart(tmp_path):
    from brain.adapters.turso_learning_store import (
        TursoAttributionStore, TursoEdgeStore, TursoPredictionStore, TursoSourceStore,
    )
    from brain.learning import LearningService

    path = str(tmp_path / "deferred-restart.sqlite")
    db = TursoDatabase(path)
    svc, edge, pred, outcome = _learning_fixture(db)
    inbox = TursoSensoryInbox(db)
    owner = inbox.acquire_execution()
    operation = svc.predictions.enqueue_deferred_outcome(svc, outcome)
    assert svc.predictions.enqueue_deferred_outcome(svc, outcome) == operation
    with pytest.raises(ValueError, match="ownership"):
        svc.predictions.drain_deferred_outcome(svc)
    assert svc.predictions.deferred_status() == {"pending": 1, "completed": 0}
    assert svc.predictions.deferred_retry_status() == {"waiting": 0, "blocked": 0}
    assert db.fetchone("SELECT count(*) AS n FROM brain_learning_receipts")["n"] == 0
    inbox.release_execution(owner)
    db.close()
    db = TursoDatabase(path)
    try:
        svc = LearningService(TursoEventStore(db), predictions=TursoPredictionStore(db),
                              edges=TursoEdgeStore(db), attributions=TursoAttributionStore(db),
                              sources=TursoSourceStore(db))
        result = svc.predictions.drain_deferred_outcome(svc)
        assert result.attribution.outcome_id == outcome.id
        assert svc.predictions.deferred_status() == {"pending": 0, "completed": 1}
        before = svc.event_store.read_all()
        assert svc.predictions.drain_deferred_outcome(svc) is None
        assert svc.record_outcome(outcome) == result
        assert svc.event_store.read_all() == before
    finally:
        db.close()


@pytest.mark.parametrize("fault", ["brain_learning_receipts", "brain_learning_adaptation", "brain_deferred_operations"])
def test_deferred_completion_fault_rolls_back_learning(tmp_path, fault, monkeypatch):
    from datetime import timedelta
    from brain.adapters import turso_learning_store
    now = turso_learning_store.utcnow()
    monkeypatch.setattr(turso_learning_store, "utcnow", lambda: now)
    db = TursoDatabase(str(tmp_path / "deferred-fault.sqlite"))
    try:
        svc, edge, pred, outcome = _learning_fixture(db)
        svc.predictions.enqueue_deferred_outcome(svc, outcome)
        before = svc.event_store.read_all()
        verb = "UPDATE" if fault == "brain_deferred_operations" else "INSERT"
        db.execute(f"CREATE TRIGGER deferred_fault BEFORE {verb} ON {fault} "
                   "BEGIN SELECT RAISE(ABORT,'deferred fault'); END")
        db.commit()
        with pytest.raises(Exception, match="deferred fault"):
            svc.predictions.drain_deferred_outcome(svc)
        assert svc.event_store.read_all() == before
        assert svc.predictions.get(pred.id).status == pred.status
        assert svc.edges.get_edge(edge.id) == edge
        assert svc.predictions.deferred_status() == {"pending": 1, "completed": 0}
        assert db.fetchone("SELECT count(*) AS n FROM brain_learning_receipts")["n"] == 0
        db.execute("DROP TRIGGER deferred_fault")
        db.commit()
        assert svc.predictions.drain_deferred_outcome(svc) is None
        now += timedelta(seconds=6)
        assert svc.predictions.drain_deferred_outcome(svc).attribution.outcome_id == outcome.id
        assert svc.predictions.deferred_status() == {"pending": 0, "completed": 1}
    finally:
        db.close()


def test_deferred_operation_rejects_identity_and_payload_conflict(tmp_path):
    from dataclasses import replace

    db = TursoDatabase(str(tmp_path / "deferred-conflict.sqlite"))
    try:
        svc, edge, pred, outcome = _learning_fixture(db)
        svc.predictions.enqueue_deferred_outcome(svc, outcome)
        with pytest.raises(ValueError, match="identity conflicts"):
            svc.predictions.enqueue_deferred_outcome(svc, replace(outcome, value_created=.2))
        db.execute("UPDATE brain_deferred_operations SET request_sha256=?", ("0" * 64,))
        db.commit()
        before = svc.event_store.read_all()
        with pytest.raises(ValueError, match="request integrity mismatch"):
            svc.predictions.drain_deferred_outcome(svc)
        assert svc.event_store.read_all() == before
        assert svc.predictions.deferred_status() == {"pending": 1, "completed": 0}
    finally:
        db.close()


def test_deferred_concurrent_workers_share_one_learning_receipt(tmp_path):
    from brain.adapters.turso_learning_store import (
        TursoAttributionStore, TursoEdgeStore, TursoPredictionStore, TursoSourceStore,
    )
    from brain.learning import LearningService

    path = str(tmp_path / "deferred-concurrent.sqlite")
    a, b = TursoDatabase(path), TursoDatabase(path)
    try:
        first, edge, pred, outcome = _learning_fixture(a)
        second = LearningService(TursoEventStore(b), predictions=TursoPredictionStore(b),
                                 edges=TursoEdgeStore(b), attributions=TursoAttributionStore(b),
                                 sources=TursoSourceStore(b))
        first.predictions.enqueue_deferred_outcome(first, outcome)
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda svc: svc.predictions.drain_deferred_outcome(svc),
                                    [first, second]))
        assert any(result is not None for result in results)
        assert a.fetchone("SELECT count(*) AS n FROM brain_learning_receipts")["n"] == 1
        assert a.fetchone("SELECT count(*) AS n FROM brain_learning_adaptation")["n"] == 1
        assert first.predictions.deferred_status() == {"pending": 0, "completed": 1}
        assert first.event_store.count_by_type(["outcome.recorded"]) == {"outcome.recorded": 1}
    finally:
        a.close()
        b.close()


def test_deferred_poison_request_does_not_block_independent_learning(tmp_path):
    from dataclasses import replace

    db = TursoDatabase(str(tmp_path / "deferred-poison.sqlite"))
    try:
        svc, edge, pred, outcome = _learning_fixture(db)
        first = svc.predictions.enqueue_deferred_outcome(svc, outcome)
        db.execute("UPDATE brain_deferred_operations SET request_sha256=? WHERE operation_id=?",
                   ("0" * 64, first))
        db.commit()
        valid = replace(outcome, id=uuid4())
        svc.predictions.enqueue_deferred_outcome(svc, valid)
        with pytest.raises(ValueError, match="request integrity mismatch"):
            svc.predictions.execute_deferred_outcome(svc, first)
        assert svc.predictions.deferred_retry_status() == {"waiting": 0, "blocked": 1}
        assert svc.predictions.drain_deferred_outcome(svc).attribution.outcome_id == valid.id
        assert svc.predictions.deferred_status() == {"pending": 1, "completed": 1}
        assert svc.predictions.drain_deferred_outcome(svc) is None
    finally:
        db.close()


def test_deferred_retry_budget_and_backoff_survive_restart(tmp_path, monkeypatch):
    from datetime import timedelta
    from brain.adapters import turso_learning_store as adapter
    from brain.learning import LearningService

    path = str(tmp_path / "retry-budget.sqlite")
    db = TursoDatabase(path)
    svc, edge, pred, outcome = _learning_fixture(db)
    operation = svc.predictions.enqueue_deferred_outcome(svc, outcome)
    now = adapter.utcnow()
    monkeypatch.setattr(adapter, "utcnow", lambda: now)
    db.execute("CREATE TRIGGER fail_deferred_learning BEFORE INSERT ON brain_learning_receipts "
               "BEGIN SELECT RAISE(ABORT,'learning failure'); END")
    db.commit()
    for attempt in range(1, 4):
        with pytest.raises(Exception, match="learning failure"):
            svc.predictions.drain_deferred_outcome(svc)
        control = db.fetchone("SELECT * FROM brain_deferred_retry_control WHERE operation_id=?", (operation,))
        assert control["failures"] == attempt
        assert svc.predictions.drain_deferred_outcome(svc) is None
        now += timedelta(seconds=20)
    assert control["state"] == "blocked"
    db.close()
    db = TursoDatabase(path)
    try:
        svc = LearningService(TursoEventStore(db), predictions=adapter.TursoPredictionStore(db),
                              edges=adapter.TursoEdgeStore(db),
                              attributions=adapter.TursoAttributionStore(db),
                              sources=adapter.TursoSourceStore(db))
        db.execute("DROP TRIGGER fail_deferred_learning")
        db.commit()
        assert svc.predictions.deferred_retry_status() == {"waiting": 0, "blocked": 1}
        assert svc.predictions.drain_deferred_outcome(svc) is None
        with pytest.raises(adapter.DeferredNotReady, match="reconciliation"):
            svc.record_outcome(outcome)
        assert db.fetchone("SELECT count(*) AS n FROM brain_learning_receipts")["n"] == 0
        assert svc.predictions.deferred_status() == {"pending": 1, "completed": 0}
    finally:
        db.close()


def test_stale_failure_report_cannot_reclassify_completed_deferred_operation(tmp_path):
    db = TursoDatabase(str(tmp_path / "stale-failure.sqlite"))
    try:
        svc, edge, pred, outcome = _learning_fixture(db)
        operation = svc.predictions.enqueue_deferred_outcome(svc, outcome)
        selected = db.fetchone("SELECT * FROM brain_deferred_operations WHERE operation_id=?", (operation,))
        svc.predictions.drain_deferred_outcome(svc)
        svc.predictions._record_deferred_failure(selected, None, integrity=False,
                                                  reason="execution_failed")
        assert svc.predictions.deferred_status() == {"pending": 0, "completed": 1}
        assert svc.predictions.deferred_retry_status() == {"waiting": 0, "blocked": 0}
        assert db.fetchone("SELECT count(*) AS n FROM brain_deferred_retry_control")["n"] == 0
    finally:
        db.close()
