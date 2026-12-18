from __future__ import annotations

from datetime import datetime, timedelta, timezone
from uuid import UUID

import pytest

from brain.adapters.turso import (
    TursoDatabase,
    TursoEventStore,
    TursoProjectionCheckpointStore,
    TursoTelemetryStore,
)
from brain.adapters.turso_brain_store import TursoBrainStore
from brain.events import BrainEvent
from brain.storage_policy import StoragePolicy, StoragePressure

UTC = timezone.utc
BASE = datetime(2026, 8, 28, 12, 0, tzinfo=UTC)


def uid(value: int) -> UUID:
    return UUID(int=value)


def event(
    value: int,
    *,
    event_type: str = "fixture.updated",
    seconds: int = 0,
    causation: int | None = None,
    correlation: int | None = None,
) -> BrainEvent:
    return BrainEvent(
        id=uid(value),
        event_type=event_type,
        aggregate_type="belief",
        aggregate_id=uid(10_000 + value),
        causation_id=uid(causation) if causation is not None else None,
        correlation_id=uid(correlation) if correlation is not None else None,
        payload={"value": value, "nested": {"stable": True}},
        occurred_at=BASE + timedelta(seconds=seconds),
    )


@pytest.fixture
def db(tmp_path):
    database = TursoDatabase(str(tmp_path / "brain.sqlite"))
    try:
        yield database
    finally:
        database.close()


def test_append_is_idempotent_and_preserves_causation_correlation(db):
    store = TursoEventStore(db)
    original = event(1, causation=91, correlation=92)

    store.append(original)
    store.append(original)

    rows = store.read_all()
    assert len(rows) == 1
    assert rows[0] == original
    assert rows[0].causation_id == uid(91)
    assert rows[0].correlation_id == uid(92)
    assert store.count_by_type(["fixture.updated"]) == {"fixture.updated": 1}


def test_append_many_matches_postgres_submitted_count_semantics(db):
    store = TursoEventStore(db)
    first = event(1)
    second = event(2, event_type="fixture.completed")

    assert store.append_many([first, second, first]) == 3
    assert [item.id for item in store.read_all()] == [first.id, second.id]
    assert store.count_by_type(["fixture.updated", "fixture.completed"]) == {
        "fixture.updated": 1,
        "fixture.completed": 1,
    }


def test_chronological_replay_is_occurred_at_then_id_not_append_order(db):
    store = TursoEventStore(db)
    later = event(3, seconds=20)
    same_time_high_id = event(2, seconds=10)
    same_time_low_id = event(1, seconds=10)

    store.append_many([later, same_time_high_id, same_time_low_id])

    assert [item.id for item in store.read_all()] == [
        same_time_low_id.id,
        same_time_high_id.id,
        later.id,
    ]


def test_read_recent_filters_types_and_returns_newest_first(db):
    store = TursoEventStore(db)
    events = [
        event(1, event_type="a", seconds=1),
        event(2, event_type="b", seconds=2),
        event(3, event_type="a", seconds=3),
        event(4, event_type="a", seconds=4),
    ]
    store.append_many(events)

    assert [item.id for item in store.read_recent(event_types=["a"], limit=2)] == [
        uid(4),
        uid(3),
    ]
    assert store.read_recent(event_types=[], limit=10) == []
    assert store.read_recent(event_types=["a"], limit=0) == []


def test_read_after_uses_strict_postgres_cursor_semantics(db):
    store = TursoEventStore(db)
    first = event(1, seconds=10)
    second = event(2, seconds=10)
    third = event(3, seconds=11)
    store.append_many([first, second, third])

    assert [item.id for item in store.read_after(first.occurred_at, first.id)] == [
        second.id,
        third.id,
    ]
    assert [item.id for item in store.read_after(second.occurred_at, second.id)] == [third.id]


def test_projection_checkpoint_save_get_and_overwrite_equivalence(db):
    checkpoints = TursoProjectionCheckpointStore(db)
    assert checkpoints.get("beliefs") is None

    checkpoints.save(
        "beliefs",
        last_event_id=uid(1),
        event_count=7,
        state={"version": 1, "nested": {"ok": True}},
    )
    first = checkpoints.get("beliefs")
    assert first is not None
    assert first["projection_name"] == "beliefs"
    assert first["last_event_id"] == uid(1)
    assert first["event_count"] == 7
    assert first["state"] == {"version": 1, "nested": {"ok": True}}

    checkpoints.save(
        "beliefs",
        last_event_id=uid(2),
        event_count=8,
        state={"version": 2},
    )
    second = checkpoints.get("beliefs")
    assert second is not None
    assert second["last_event_id"] == uid(2)
    assert second["event_count"] == 8
    assert second["state"] == {"version": 2}


def test_compaction_preserves_complete_replay_across_archive_and_hot_history(db):
    store = TursoEventStore(db)
    old = [event(1, seconds=1), event(2, seconds=2), event(3, seconds=3)]
    hot = event(4, seconds=100)
    store.append_many([*old, hot])

    result = store.compact_before(BASE + timedelta(seconds=50), max_events=10)

    assert result["compacted"] == 3
    assert result["segment_id"]
    assert len(result["sha256"]) == 64
    assert [item.id for item in store.read_all()] == [uid(1), uid(2), uid(3), uid(4)]
    assert [item.id for item in store.read_recent(event_types=["fixture.updated"], limit=4)] == [
        uid(4), uid(3), uid(2), uid(1)
    ]
    assert [item.id for item in store.read_after(old[1].occurred_at, old[1].id)] == [uid(3), uid(4)]


def test_duplicate_id_stays_idempotent_after_hot_event_is_archived(db):
    store = TursoEventStore(db)
    original = event(1, seconds=1)
    store.append(original)
    assert store.compact_before(BASE + timedelta(seconds=2))["compacted"] == 1

    assert db.fetchone("SELECT count(*) AS n FROM brain_events")["n"] == 0
    assert db.fetchone("SELECT count(*) AS n FROM brain_event_ids")["n"] == 1

    store.append(original)

    assert [item.id for item in store.read_all()] == [original.id]
    assert db.fetchone("SELECT count(*) AS n FROM brain_event_ids")["n"] == 1
    assert store.count_by_type([original.event_type]) == {original.event_type: 1}


def test_archive_segment_tamper_is_detected_before_replay(db):
    store = TursoEventStore(db)
    store.append(event(1, seconds=1))
    store.compact_before(BASE + timedelta(seconds=2))
    db.execute("UPDATE brain_event_segments SET payload=?", (b"tampered",))
    db.commit()

    with pytest.raises(RuntimeError, match="integrity check failed"):
        store.read_all()


def test_telemetry_is_disposable_and_separate_from_canonical_events(db):
    policy = StoragePolicy(budget_bytes=10**12)
    telemetry = TursoTelemetryStore(db, storage_policy=policy)
    store = TursoEventStore(db, storage_policy=policy)

    store.append(event(1))
    assert telemetry.append(
        "request.duration",
        {"ms": 12},
        occurred_at=BASE,
        expires_at=BASE + timedelta(hours=1),
    )
    assert db.fetchone("SELECT count(*) AS n FROM brain_telemetry")["n"] == 1
    assert len(store.read_all()) == 1

    assert telemetry.prune_expired(BASE + timedelta(hours=2)) == 1
    assert db.fetchone("SELECT count(*) AS n FROM brain_telemetry")["n"] == 0
    assert len(store.read_all()) == 1


def test_storage_pressure_refuses_optional_telemetry_but_not_canonical_events(db, monkeypatch):
    policy = StoragePolicy(
        budget_bytes=100,
        compact_at=0.60,
        aggressive_at=0.70,
        throttle_optional_at=0.80,
        refuse_optional_at=0.85,
    )
    monkeypatch.setattr(db, "estimated_size_bytes", lambda: 90)
    telemetry = TursoTelemetryStore(db, storage_policy=policy)
    event_store = TursoEventStore(db, storage_policy=policy)

    assert telemetry.append(
        "disposable",
        {"drop": "allowed"},
        occurred_at=BASE,
        expires_at=BASE + timedelta(days=1),
    ) is False

    canonical = event(1)
    event_store.append(canonical)
    assert [item.id for item in event_store.read_all()] == [canonical.id]


def test_storage_pressure_thresholds_are_machine_deterministic():
    policy = StoragePolicy(budget_bytes=100)
    assert policy.pressure(59) is StoragePressure.NORMAL
    assert policy.pressure(60) is StoragePressure.COMPACT
    assert policy.pressure(70) is StoragePressure.AGGRESSIVE_COMPACTION
    assert policy.pressure(80) is StoragePressure.THROTTLE_OPTIONAL
    assert policy.pressure(85) is StoragePressure.REFUSE_OPTIONAL
    assert policy.optional_writes_allowed(84)
    assert not policy.optional_writes_allowed(85)


def test_turso_cognition_counters_accept_shared_api_refresh_budget(db):
    from brain.adapters.turso_cognition import TursoSensoryInbox
    from brain.cycle import CognitiveCycle, CognitiveStimulus

    store = TursoBrainStore(db=db)
    inbox = TursoSensoryInbox(db)
    owner = inbox.acquire_execution()
    assert owner is not None
    for count in (1, 2):
        item_id = inbox.enqueue(source_key="fixture", content="report", claim="claim")
        item = inbox.claim_next(owner)
        staged = inbox.stage_cycle(owner)
        result = CognitiveCycle(staged).process(CognitiveStimulus(
            content="report", source_id="fixture", claim="claim",
            metadata={"inbox_id": str(item_id), "claim_attempt": item["attempts"]}))
        inbox.commit_staged_cycle(owner, item, result, staged)
        assert store.cognition_counters(5.0)["cycle.completed"] == count
        assert store.cognition_counters(5.0)["signal.enqueued"] == count
    assert store.cognition_counters()["cycle.completed"] == 2
    inbox.release_execution(owner)


@pytest.mark.parametrize("table", ["brain_events", "brain_event_type_counts"])
def test_single_append_failure_rolls_back_identity_and_allows_retry(db, table):
    store = TursoEventStore(db)
    original = event(1)
    db.execute(f"CREATE TRIGGER reject_append BEFORE INSERT ON {table} "
               "BEGIN SELECT RAISE(ABORT,'append fault'); END")
    db.commit()
    with pytest.raises(Exception, match="append fault"):
        store.append(original)
    assert db.fetchone("SELECT count(*) AS n FROM brain_event_ids")["n"] == 0
    assert store.read_all() == []
    db.execute("DROP TRIGGER reject_append")
    db.commit()
    store.append(original)
    assert store.read_all() == [original]
    assert store.count_by_type([original.event_type]) == {original.event_type: 1}


def test_compaction_ignored_delete_rolls_back_segment(db):
    store = TursoEventStore(db)
    original = event(1)
    store.append(original)
    db.execute("CREATE TRIGGER ignore_delete BEFORE DELETE ON brain_events "
               "BEGIN SELECT RAISE(IGNORE); END")
    db.commit()
    with pytest.raises(RuntimeError, match="source changed"):
        store.compact_before(BASE + timedelta(seconds=1))
    assert db.fetchone("SELECT count(*) AS n FROM brain_event_segments")["n"] == 0
    assert store.read_all() == [original]


def test_concurrent_compaction_cannot_archive_stale_selection(tmp_path, monkeypatch):
    import sqlite3

    path = str(tmp_path / "compaction-race.sqlite")
    first, second = TursoDatabase(path), TursoDatabase(path)
    first.execute("PRAGMA journal_mode=WAL").fetchone()
    a, b = TursoEventStore(first), TursoEventStore(second)
    original = event(1)
    a.append(original)
    cutoff = BASE + timedelta(seconds=1)
    fetch = first.fetchall

    def race(sql, params=()):
        rows = fetch(sql, params)
        if "WHERE occurred_at < ?" in sql:
            assert b.compact_before(cutoff)["compacted"] == 1
        return rows

    monkeypatch.setattr(first, "fetchall", race)
    with pytest.raises((sqlite3.OperationalError, RuntimeError)):
        a.compact_before(cutoff)
    assert b.read_all() == [original]
    assert second.fetchone("SELECT count(*) AS n FROM brain_event_segments")["n"] == 1
    assert second.fetchone("SELECT count(*) AS n FROM brain_events")["n"] == 0
    assert b.compact_before(cutoff)["compacted"] == 0
    first.close()
    second.close()


def test_recent_replay_includes_newer_archived_events_even_when_hot_limit_is_full(db):
    store = TursoEventStore(db)
    newest = event(2, seconds=20)
    store.append(newest)
    store.compact_before(BASE + timedelta(seconds=30))
    # A backdated observation can arrive after compaction.
    older = event(1, seconds=10)
    store.append(older)
    assert store.read_recent(event_types=[newest.event_type], limit=1) == [newest]


@pytest.mark.parametrize("reader", ["read_all", "read_after", "read_recent"])
def test_replay_uses_one_snapshot_during_compaction(tmp_path, monkeypatch, reader):
    path = str(tmp_path / "replay-race.sqlite")
    first, second = TursoDatabase(path), TursoDatabase(path)
    a, b = TursoEventStore(first), TursoEventStore(second)
    original = event(1, seconds=1)
    a.append(original)
    fetch = first.fetchall
    calls = []

    def race(sql, params=()):
        rows = fetch(sql, params)
        calls.append(sql)
        if len(calls) == 1:
            assert b.compact_before(BASE + timedelta(seconds=2))["compacted"] == 1
        return rows

    monkeypatch.setattr(first, "fetchall", race)
    if reader == "read_recent":
        result = a.read_recent(event_types=[original.event_type], limit=10)
    elif reader == "read_after":
        result = a.read_after(BASE, uid(0))
    else:
        result = a.read_all()
    assert result == [original]
    assert len(calls) == 1
    assert b.read_all() == [original]
    first.close()
    second.close()


def test_replay_rejects_duplicate_hot_archive_identity(db):
    store = TursoEventStore(db)
    original = event(1)
    store.append(original)
    store.compact_before(BASE + timedelta(seconds=1))
    db.execute(
        "INSERT INTO brain_events(id,event_type,aggregate_type,aggregate_id,causation_id,correlation_id,payload,occurred_at) "
        "VALUES (?,?,?,?,?,?,?,?)", store._event_values(original),
    )
    db.commit()
    with pytest.raises(RuntimeError, match="duplicate canonical event identity"):
        store.read_all()


def test_replay_rejects_archive_count_mismatch(db):
    store = TursoEventStore(db)
    store.append(event(1))
    store.compact_before(BASE + timedelta(seconds=1))
    db.execute("UPDATE brain_event_segments SET event_count=2")
    db.commit()
    with pytest.raises(RuntimeError, match="segment count mismatch"):
        store.read_all()


def test_replay_rejects_malformed_payload_instead_of_empty_object(db):
    import json

    store = TursoEventStore(db)
    store.append(event(1))
    db.execute("UPDATE brain_events SET payload=?", ("not-json",))
    db.commit()
    with pytest.raises((json.JSONDecodeError, RuntimeError)):
        store.read_all()


@pytest.mark.parametrize("archived", [False, True])
@pytest.mark.parametrize("field", ["payload", "event_type", "aggregate_id", "causation_id", "correlation_id", "occurred_at", "aggregate_type"])
def test_duplicate_identity_requires_full_canonical_equivalence(db, archived, field):
    from dataclasses import replace

    store = TursoEventStore(db)
    original = event(1, causation=91, correlation=92)
    store.append(original)
    if archived:
        store.compact_before(BASE + timedelta(seconds=1))
    differences = {
        "payload": {"value": 999},
        "event_type": "contradictory.event",
        "aggregate_id": uid(999),
        "causation_id": uid(999),
        "correlation_id": uid(999),
        "occurred_at": BASE + timedelta(seconds=1),
        "aggregate_type": "different",
    }
    store.append(original)
    with pytest.raises(RuntimeError, match="identity conflicts"):
        store.append(replace(original, **{field: differences[field]}))
    assert store.read_all() == [original]
    assert store.count_by_type([original.event_type]) == {original.event_type: 1}


def test_conflicting_batch_rolls_back_other_new_events(db):
    from dataclasses import replace

    store = TursoEventStore(db)
    original = event(1)
    store.append(original)
    with pytest.raises(RuntimeError, match="identity conflicts"):
        store.append_many([event(2), replace(original, payload={"different": True})])
    assert store.read_all() == [original]
    assert db.fetchone("SELECT count(*) AS n FROM brain_event_ids")["n"] == 1


def test_orphan_identity_is_not_acknowledged_as_success(db):
    store = TursoEventStore(db)
    original = event(1)
    store.append(original)
    db.execute("DELETE FROM brain_events WHERE id=?", (str(original.id),))
    db.commit()
    with pytest.raises(RuntimeError, match="no unique historical record"):
        store.append(original)
    assert store.read_all() == []
    assert db.fetchone("SELECT count(*) AS n FROM brain_event_ids")["n"] == 1


@pytest.mark.parametrize("table", ["brain_events", "brain_event_type_counts"])
def test_direct_belief_creation_rolls_back_projection_and_cache(db, table):
    from brain.runtime import BrainRuntime

    store = TursoBrainStore(db=db)
    runtime = BrainRuntime(store)
    db.execute(f"CREATE TRIGGER belief_fault BEFORE INSERT ON {table} "
               "BEGIN SELECT RAISE(ABORT,'belief fault'); END")
    db.commit()
    with pytest.raises(Exception, match="belief fault"):
        runtime.create_belief("direct claim")
    assert not store.beliefs
    assert db.fetchone("SELECT count(*) AS n FROM beliefs")["n"] == 0
    assert db.fetchone("SELECT count(*) AS n FROM brain_event_ids")["n"] == 0
    assert store.read_all() == []


@pytest.mark.parametrize("table", ["belief_evidence", "brain_events", "brain_event_type_counts"])
def test_direct_learning_rolls_back_evidence_belief_and_ledger(db, table):
    from brain.domain import Evidence
    from brain.runtime import BrainRuntime

    store = TursoBrainStore(db=db)
    runtime = BrainRuntime(store)
    belief = runtime.create_belief("direct claim")
    evidence = Evidence("observation", "operator", .8)
    before = store.read_all()
    db.execute(f"CREATE TRIGGER learn_fault BEFORE INSERT ON {table} "
               "BEGIN SELECT RAISE(ABORT,'learning fault'); END")
    db.commit()
    with pytest.raises(Exception, match="learning fault"):
        runtime.learn(belief, evidence, True)
    assert store.beliefs[belief.id] == belief
    assert not store.evidence
    assert store.read_all() == before
    assert db.fetchone("SELECT count(*) AS n FROM evidence")["n"] == 0
    assert db.fetchone("SELECT count(*) AS n FROM belief_evidence")["n"] == 0
    assert db.fetchone("SELECT version FROM beliefs")["version"] == belief.version


def test_direct_learning_rejects_stale_worker_snapshot_and_replays(db, tmp_path):
    from brain.domain import Evidence
    from brain.projections import default_projection_engine
    from brain.runtime import BrainRuntime

    store = TursoBrainStore(db=db)
    runtime = BrainRuntime(store)
    belief = runtime.create_belief("direct claim")
    other_db = TursoDatabase(str(tmp_path / "brain.sqlite"))
    try:
        other_store = TursoBrainStore(db=other_db)
        other_runtime = BrainRuntime(other_store)
        stale = other_store.beliefs[belief.id]
        first = runtime.learn(belief, Evidence("first report", "source-a", .8), True)
        before = store.read_all()
        with pytest.raises(ValueError, match="stale belief version"):
            other_runtime.learn(stale, Evidence("stale report", "source-b", .8), True)
        assert store.read_all() == before
        other_store.hydrate()
        second = other_runtime.learn(other_store.beliefs[belief.id],
                                     Evidence("second report", "source-b", .8), True)
        assert second.version == first.version + 1
        projection = default_projection_engine().replay(store.read_all())["beliefs"][belief.id]
        assert projection["confidence"] == second.confidence
        assert projection["version"] == second.version
        assert set(projection["supporting_evidence"]) == {str(x) for x in second.supporting_evidence}
    finally:
        other_db.close()


def test_direct_belief_and_evidence_writes_reject_active_owner(db):
    from brain.adapters.turso_cognition import TursoSensoryInbox
    from brain.domain import Evidence
    from brain.runtime import BrainRuntime

    store = TursoBrainStore(db=db)
    runtime = BrainRuntime(store)
    belief = runtime.create_belief("direct claim")
    inbox = TursoSensoryInbox(db)
    owner = inbox.acquire_execution()
    before = store.read_all()
    with pytest.raises(ValueError, match="ownership"):
        runtime.create_belief("blocked")
    with pytest.raises(ValueError, match="ownership"):
        runtime.learn(belief, Evidence("blocked", "operator", .8), True)
    with pytest.raises(ValueError, match="ownership"):
        store.save(Evidence("blocked direct", "operator", .8))
    assert store.read_all() == before
    assert not store.evidence
    inbox.release_execution(owner)
    assert runtime.learn(belief, Evidence("allowed", "operator", .8), True).version == 2


def test_direct_learning_rejects_divergent_projection(db):
    from brain.domain import Evidence
    from brain.runtime import BrainRuntime

    store = TursoBrainStore(db=db)
    runtime = BrainRuntime(store)
    belief = runtime.create_belief("direct claim")
    db.execute("UPDATE beliefs SET confidence=.99")
    db.commit()
    before = store.read_all()
    with pytest.raises(ValueError, match="diverges"):
        runtime.learn(belief, Evidence("report", "operator", .8), True)
    assert store.read_all() == before
    assert db.fetchone("SELECT confidence FROM beliefs")["confidence"] == .99
    assert db.fetchone("SELECT count(*) AS n FROM evidence")["n"] == 0


@pytest.mark.parametrize("table", ["graph_nodes", "graph_edges", "brain_events", "brain_event_type_counts", "brain_graph_operations"])
def test_graph_assertion_rolls_back_all_effects(db, table):
    from brain.domain import Edge
    store = TursoBrainStore(db=db)
    edge = Edge(uid(10), uid(20), "supports")
    db.execute(f"CREATE TRIGGER graph_fault BEFORE INSERT ON {table} "
               "BEGIN SELECT RAISE(ABORT,'graph fault'); END")
    db.commit()
    with pytest.raises(Exception, match="graph fault"):
        store.assert_graph_edge(edge, operation_id=uid(50))
    for name in ("graph_nodes", "graph_edges", "brain_event_ids", "brain_graph_operations"):
        assert db.fetchone(f"SELECT count(*) AS n FROM {name}")["n"] == 0
    assert store.read_all() == []
    assert not store.nodes and not store.edges


def test_graph_assertion_preserves_existing_node_and_evidence(db):
    from brain.domain import Edge, Evidence, Node
    from brain.projections import default_projection_engine
    store = TursoBrainStore(db=db)
    node = Node("institution", "established", {"country": "CA"}, id=uid(10))
    store.upsert_node(node)
    from brain.runtime import BrainRuntime
    runtime = BrainRuntime(store)
    belief = runtime.create_belief("report")
    evidence = Evidence("report", "source", .7)
    runtime.learn(belief, evidence, True)
    edge = Edge(node.id, uid(20), "supports", evidence_ids={evidence.id})
    result = store.assert_graph_edge(edge, operation_id=uid(50))
    assert result["knowledge_status"] == "operator_assertion_unverified"
    assert result["current"]["evidence_ids"] == [str(evidence.id)]
    store.hydrate()
    assert store.nodes[node.id] == node
    replay = default_projection_engine().replay(store.read_all())
    assert replay["edges"][str(edge.id)] == result["current"]
    assert replay["graph_nodes"][str(node.id)]["properties"] == node.properties


def test_graph_receipt_archive_retry_and_stale_revision(db, tmp_path):
    from dataclasses import replace
    from brain.domain import Edge, utcnow
    store = TursoBrainStore(db=db)
    edge = Edge(uid(10), uid(20), "supports")
    first = store.assert_graph_edge(edge, operation_id=uid(50))
    other_db = TursoDatabase(str(tmp_path / "brain.sqlite"))
    try:
        other = TursoBrainStore(db=other_db)
        revised = replace(edge, weight=.8, updated_at=utcnow())
        second = other.assert_graph_edge(revised, operation_id=uid(51), expected_revision=first["revision"])
        assert second["previous"] == first["current"]
        assert second["revision"] != first["revision"]
        with pytest.raises(ValueError, match="stale graph revision"):
            store.assert_graph_edge(replace(edge, weight=.3), operation_id=uid(52),
                                    expected_revision=first["revision"])
        store.event_store.compact_before(utcnow() + timedelta(seconds=1))
        assert store.assert_graph_edge(edge, operation_id=uid(50)) == first
        assert store.graph_edge_revision(edge.id)["current"] == second["current"]
        with pytest.raises(ValueError, match="identity conflicts"):
            store.assert_graph_edge(replace(edge, weight=.1), operation_id=uid(50))
        assert db.fetchone("SELECT count(*) AS n FROM brain_graph_operations")["n"] == 2
    finally:
        other_db.close()


def test_graph_assertion_rejects_owner_missing_evidence_and_reassigned_identity(db):
    from dataclasses import replace
    from brain.adapters.turso_cognition import TursoSensoryInbox
    from brain.domain import Edge
    store = TursoBrainStore(db=db)
    edge = Edge(uid(10), uid(20), "supports")
    inbox = TursoSensoryInbox(db)
    owner = inbox.acquire_execution()
    with pytest.raises(ValueError, match="ownership"):
        store.assert_graph_edge(edge, operation_id=uid(50))
    inbox.release_execution(owner)
    with pytest.raises(ValueError, match="evidence reference"):
        store.assert_graph_edge(replace(edge, evidence_ids={uid(999)}), operation_id=uid(50))
    first = store.assert_graph_edge(edge, operation_id=uid(50))
    with pytest.raises(ValueError, match="cannot be reassigned"):
        store.assert_graph_edge(replace(edge, target=uid(30)), operation_id=uid(51),
                                expected_revision=first["revision"])
    assert len(store.read_all()) == 1


def test_graph_revision_tokens_never_repeat_when_state_repeats(db):
    from dataclasses import replace
    from brain.domain import Edge
    store = TursoBrainStore(db=db)
    edge = Edge(uid(10), uid(20), "supports")
    first = store.assert_graph_edge(edge, operation_id=uid(50))
    second = store.assert_graph_edge(replace(edge, weight=.8), operation_id=uid(51),
                                    expected_revision=first["revision"])
    third = store.assert_graph_edge(edge, operation_id=uid(52), expected_revision=second["revision"])
    assert third["current"] == first["current"]
    assert [x["revision_number"] for x in (first, second, third)] == [1, 2, 3]
    assert len({x["revision"] for x in (first, second, third)}) == 3
    assert third["previous_event_id"] == second["event_id"]
    with pytest.raises(ValueError, match="stale graph revision"):
        store.assert_graph_edge(edge, operation_id=uid(53), expected_revision=first["revision"])


@pytest.mark.parametrize("damage", ["missing_head", "sequence", "state"])
def test_graph_identity_rejects_missing_or_inconsistent_head(db, damage):
    from brain.domain import Edge
    store = TursoBrainStore(db=db)
    edge = Edge(uid(10), uid(20), "supports")
    first = store.assert_graph_edge(edge, operation_id=uid(50))
    if damage == "missing_head":
        db.execute("DELETE FROM brain_graph_edge_identity")
    elif damage == "sequence":
        db.execute("UPDATE brain_graph_edge_identity SET revision_number=2")
    else:
        db.execute("UPDATE brain_graph_edge_identity SET state='null'")
    db.commit()
    before = store.read_all()
    with pytest.raises(ValueError, match="graph identity|canonical identity"):
        store.assert_graph_edge(edge, operation_id=uid(51), expected_revision=first["revision"])
    assert store.read_all() == before


def test_historical_unindexed_deleted_graph_identity_is_not_unused(db):
    from brain.domain import Edge
    store = TursoBrainStore(db=db)
    edge = Edge(uid(10), uid(20), "supports")
    # Simulate an already-existing historical record before the write guard.
    # This is test-only SQL, not a production import or a generic append bypass.
    historical = BrainEvent("graph.edge_rewired", "edge", edge.id,
                            {"operation": "prune_edge", "current": {"weight": 0}})
    values = TursoEventStore._event_values(historical)
    db.execute("INSERT INTO brain_event_ids(id,occurred_at) VALUES (?,?)", (values[0], values[7]))
    db.execute("INSERT INTO brain_events(id,event_type,aggregate_type,aggregate_id,causation_id,correlation_id,payload,occurred_at) VALUES (?,?,?,?,?,?,?,?)", values)
    db.execute("INSERT INTO brain_event_type_counts(event_type,event_count) VALUES (?,1)", (historical.event_type,))
    db.commit()
    with pytest.raises(ValueError, match="historical graph identity"):
        store.assert_graph_edge(edge, operation_id=uid(50))
    assert db.fetchone("SELECT count(*) AS n FROM graph_edges")["n"] == 0


def test_legacy_detached_rewire_blocks_graph_identity_reuse(db):
    from brain.domain import Edge
    store = TursoBrainStore(db=db)
    edge = Edge(uid(10), uid(20), "supports")
    db.execute(
        """INSERT INTO rewire_events(id,operation,target_id,reason,created_at)
           VALUES (?,'prune_edge',?,'legacy prune',?)""",
        (str(uid(51)), str(edge.id), BASE.isoformat()),
    )
    db.commit()
    with pytest.raises(ValueError, match="historical graph identity"):
        store.assert_graph_edge(edge, operation_id=uid(50))
    assert db.fetchone("SELECT count(*) AS n FROM graph_edges")["n"] == 0
    assert store.read_all() == []


@pytest.mark.parametrize("kind", [
    "graph.node_asserted.v1", "graph.edge_asserted.v1", "graph.edge_learned.v1",
    "graph.edge_rewired",
])
def test_generic_event_append_cannot_fabricate_transactional_graph_evidence(db, kind):
    store = TursoEventStore(db)
    original = event(1)
    store.append(original)
    before = store.read_all()
    forged = event(2, event_type=kind)
    with pytest.raises(ValueError, match="authorized graph transaction"):
        store.append(forged)
    with pytest.raises(ValueError, match="authorized graph transaction"):
        store.append_many([event(3), forged])
    assert store.read_all() == before
    assert db.fetchone("SELECT count(*) AS n FROM brain_event_ids")["n"] == 1
    # The counter API omits absent types. Require that no counter row exists.
    assert store.count_by_type([kind]) == {}
    assert db.fetchone("SELECT event_count FROM brain_event_type_counts WHERE event_type=?", (kind,)) is None


def test_authorized_graph_assertion_remains_available_and_generic_retry_is_denied(db):
    from brain.domain import Edge
    store = TursoBrainStore(db=db)
    edge = Edge(uid(10), uid(20), "supports")
    receipt = store.assert_graph_edge(edge, operation_id=uid(50))
    canonical = store.read_all()
    assert len(canonical) == 1
    with pytest.raises(ValueError, match="authorized graph transaction"):
        store.event_store.append(canonical[0])
    assert store.assert_graph_edge(edge, operation_id=uid(50)) == receipt
    assert store.read_all() == canonical


@pytest.mark.parametrize("kind,authority", [
    ("prediction.created", "learning"), ("prediction.resolved", "learning"),
    ("prediction.expired", "learning"), ("outcome.recorded", "learning"),
    ("learning.attribution_recorded", "learning"), ("signal.enqueued", "queue"),
])
def test_generic_writer_rejects_transactional_learning_and_ingress(db, kind, authority):
    store = TursoEventStore(db)
    baseline = event(1)
    store.append(baseline)
    forged = event(2, event_type=kind)
    with pytest.raises(ValueError, match=f"authorized {authority} transaction"):
        store.append(forged)
    with pytest.raises(ValueError, match=f"authorized {authority} transaction"):
        store.append_many([event(3), forged])
    assert store.read_all() == [baseline]
    assert db.fetchone("SELECT count(*) AS n FROM brain_event_ids")["n"] == 1
    assert store.count_by_type([kind]) == {}
    for table in ("predictions", "brain_learning_receipts", "attribution_records", "brain_sensory_inbox"):
        assert db.fetchone(f"SELECT count(*) AS n FROM {table}")["n"] == 0


def test_protected_ingress_retry_requires_durable_queue_contract(db):
    from brain.adapters.turso_cognition import TursoSensoryInbox

    inbox = TursoSensoryInbox(db)
    receipt = inbox.enqueue_idempotent(idempotency_key=uid(50), source_key="fixture",
                                       content="report", claim="claim", payload={})
    ledger = TursoEventStore(db)
    before = ledger.read_all()
    assert len(before) == 1 and before[0].event_type == "signal.enqueued"
    with pytest.raises(ValueError, match="authorized queue transaction"):
        ledger.append(before[0])
    retry = inbox.enqueue_idempotent(idempotency_key=uid(50), source_key="fixture",
                                     content="report", claim="claim", payload={})
    assert retry.id == receipt.id
    assert ledger.read_all() == before
    assert inbox.stats()["total"] == 1


@pytest.mark.parametrize("kind", [
    "belief.created", "belief.updated", "evidence.created",
    "contradiction.detected", "observation.received", "cycle.completed",
])
@pytest.mark.parametrize("owned", [False, True])
def test_generic_writer_cannot_fabricate_core_transaction_events(db, kind, owned):
    from brain.adapters.turso_cognition import TursoSensoryInbox

    store = TursoEventStore(db)
    inbox = TursoSensoryInbox(db)
    owner = inbox.acquire_execution() if owned else None
    baseline = event(1)
    store.append(baseline)
    forged = event(2, event_type=kind)
    with pytest.raises(ValueError, match="authorized cognitive transaction"):
        store.append(forged)
    with pytest.raises(ValueError, match="authorized cognitive transaction"):
        store.append_many([event(3), forged])
    assert store.read_all() == [baseline]
    assert db.fetchone("SELECT count(*) AS n FROM brain_event_ids")["n"] == 1
    assert store.count_by_type([kind]) == {}
    for table in ("beliefs", "evidence", "brain_cognitive_cycle_journal"):
        assert db.fetchone(f"SELECT count(*) AS n FROM {table}")["n"] == 0
    if owner is not None:
        inbox.release_execution(owner)


def test_direct_authorized_belief_learning_preserves_core_event_contract(db):
    from brain.domain import Evidence
    from brain.runtime import BrainRuntime

    store = TursoBrainStore(db=db)
    runtime = BrainRuntime(store)
    belief = runtime.create_belief("An attributable observation", .5)
    evidence = Evidence("An attributable observation", "independent-source", .8)
    updated = runtime.learn(belief, evidence, True)
    history = store.read_all()
    assert {e.event_type for e in history} == {
        "belief.created", "belief.updated", "evidence.created",
    }
    assert updated.version == 2
    assert evidence.id in updated.supporting_evidence
    assert db.fetchone("SELECT version FROM beliefs WHERE id=?", (str(belief.id),))["version"] == 2
    for record in history:
        with pytest.raises(ValueError, match="authorized cognitive transaction"):
            store.append(record)
    assert store.read_all() == history


@pytest.mark.parametrize("kind", ["new_belief", "new_evidence", "changed_belief", "changed_evidence"])
def test_detached_projection_save_rejected_without_state_change(db, kind):
    from dataclasses import replace
    from brain.domain import Belief, Evidence
    from brain.runtime import BrainRuntime

    store = TursoBrainStore(db=db)
    runtime = BrainRuntime(store)
    belief = runtime.create_belief("claim")
    evidence = Evidence("report", "source", .7)
    updated = runtime.learn(belief, evidence, True)
    before = store.read_all()
    state = {table: db.fetchall(f"SELECT * FROM {table}") for table in
             ("beliefs", "evidence", "belief_evidence", "brain_event_ids", "brain_event_type_counts")}
    candidate = {
        "new_belief": Belief("unrecorded claim"),
        "new_evidence": Evidence("unrecorded report", "source", .9),
        "changed_belief": replace(updated, confidence=.99),
        "changed_evidence": replace(evidence, claim="rewritten report"),
    }[kind]
    with pytest.raises(ValueError, match="audited cognitive transaction"):
        store.save(candidate)
    assert store.read_all() == before
    for table, rows in state.items():
        assert db.fetchall(f"SELECT * FROM {table}") == rows
    assert store.beliefs[updated.id] == updated
    assert store.evidence[evidence.id] == evidence


def test_direct_learning_refuses_archived_evidence_identity_with_missing_projection(db):
    from brain.domain import Evidence, utcnow
    from brain.runtime import BrainRuntime

    store = TursoBrainStore(db=db)
    runtime = BrainRuntime(store)
    first = runtime.create_belief("first")
    evidence = Evidence("report", "source", .7)
    runtime.learn(first, evidence, True)
    second = runtime.create_belief("second")
    store.event_store.compact_before(utcnow() + timedelta(seconds=1))
    # Simulate corruption of the historical projection. Do not repair or reuse.
    db.execute("DELETE FROM belief_evidence WHERE evidence_id=?", (str(evidence.id),))
    db.execute("DELETE FROM evidence WHERE id=?", (str(evidence.id),))
    db.commit()
    before = store.read_all()
    with pytest.raises(ValueError, match="evidence identity already exists"):
        runtime.learn(second, evidence, True)
    assert store.read_all() == before
    assert db.fetchone("SELECT id FROM evidence WHERE id=?", (str(evidence.id),)) is None
    assert db.fetchone("SELECT version FROM beliefs WHERE id=?", (str(second.id),))["version"] == 1


def test_direct_learning_compare_and_swap_failure_rolls_back_evidence(db):
    from brain.domain import Evidence
    from brain.runtime import BrainRuntime

    store = TursoBrainStore(db=db)
    runtime = BrainRuntime(store)
    belief = runtime.create_belief("claim")
    before = store.read_all()
    db.execute("CREATE TRIGGER ignore_belief_update BEFORE UPDATE ON beliefs "
               "BEGIN SELECT RAISE(IGNORE); END")
    db.commit()
    with pytest.raises(ValueError, match="stale belief projection version"):
        runtime.learn(belief, Evidence("report", "source", .7), True)
    assert store.read_all() == before
    assert db.fetchone("SELECT count(*) AS n FROM evidence")["n"] == 0
    assert db.fetchone("SELECT count(*) AS n FROM belief_evidence")["n"] == 0
    assert db.fetchone("SELECT version FROM beliefs")["version"] == 1
