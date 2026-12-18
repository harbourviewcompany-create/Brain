from __future__ import annotations

import json
import sqlite3
import sys
from pathlib import Path
from types import SimpleNamespace
from uuid import UUID

import pytest

from brain.adapters.turso_schema import TURSO_SCHEMA
from tools.verify_event_replay_equivalence import snapshot_replay
from tools.railway_turso_migration import (
    MultisetDigest,
    canonical_row,
    ensure_runtime_schema,
    import_to_turso,
    initialize_legacy_ledger,
    normalize,
    verify_existing_sqlite,
)


def make_runtime_sqlite(path: Path, *, event_id: str = "00000000-0000-0000-0000-000000000001") -> None:
    connection = sqlite3.connect(path)
    try:
        connection.executescript(TURSO_SCHEMA)
        connection.execute(
            """
            INSERT INTO brain_events(
                id,event_type,aggregate_type,aggregate_id,causation_id,
                correlation_id,payload,occurred_at
            ) VALUES (?,?,?,?,?,?,?,?)
            """,
            (
                event_id,
                "belief.updated",
                "belief",
                "00000000-0000-0000-0000-000000000100",
                None,
                "00000000-0000-0000-0000-000000000200",
                '{"stable":true}',
                "2026-08-28T12:00:00+00:00",
            ),
        )
        connection.execute(
            "INSERT INTO brain_event_ids(id,occurred_at) VALUES (?,?)",
            (event_id, "2026-08-28T12:00:00+00:00"),
        )
        connection.execute(
            "INSERT INTO brain_event_type_counts(event_type,event_count) VALUES ('belief.updated',1)"
        )
        connection.commit()
    finally:
        connection.close()


def fake_libsql(monkeypatch, remote_path: Path) -> None:
    module = SimpleNamespace(
        connect=lambda *, database, auth_token: sqlite3.connect(remote_path)
    )
    monkeypatch.setitem(sys.modules, "libsql", module)
    monkeypatch.setenv("TURSO_DATABASE_URL", "libsql://existing-free-db.example.turso.io")
    monkeypatch.setenv("TURSO_AUTH_TOKEN", "test-token-not-secret")


def test_normalize_produces_sqlite_stable_values():
    assert normalize(True) == 1
    assert normalize(False) == 0
    assert normalize(UUID(int=1)) == "00000000-0000-0000-0000-000000000001"
    assert normalize({"b": 2, "a": 1}) == '{"a":1,"b":2}'
    assert normalize([2, 1]) == "[2,1]"


def test_multiset_sha256_is_order_independent_but_count_sensitive():
    rows = [
        canonical_row(["id", "value"], ("a", 1)),
        canonical_row(["id", "value"], ("b", 2)),
        canonical_row(["id", "value"], ("c", 3)),
    ]
    first = MultisetDigest()
    second = MultisetDigest()
    for row in rows:
        first.add(row)
    for row in reversed(rows):
        second.add(row)
    assert first.snapshot() == second.snapshot()

    second.add(rows[0])
    assert first.snapshot() != second.snapshot()


def test_verify_existing_sqlite_generates_integrity_artifacts(tmp_path):
    database = tmp_path / "brain.sqlite"
    evidence = tmp_path / "evidence"
    make_runtime_sqlite(database)

    result = verify_existing_sqlite(database, evidence)

    assert result["verified"] is True
    assert result["table_count"] > 0
    assert (evidence / "sqlite_full_integrity.json").is_file()
    assert (evidence / "sqlite_full_verification.json").is_file()
    hashes = json.loads((evidence / "artifact_sha256.json").read_text())
    assert hashes[database.name]["sha256"]
    assert hashes[database.name]["bytes"] == database.stat().st_size


def test_existing_incompatible_runtime_table_fails_closed(tmp_path):
    database = sqlite3.connect(tmp_path / "bad.sqlite")
    try:
        database.execute("CREATE TABLE brain_events(id TEXT PRIMARY KEY)")
        with pytest.raises(RuntimeError, match="missing required columns"):
            ensure_runtime_schema(database)
    finally:
        database.close()


def test_import_to_existing_free_turso_equivalent_runtime_and_extra_tables(tmp_path, monkeypatch):
    local_path = tmp_path / "local.sqlite"
    remote_path = tmp_path / "remote.sqlite"
    evidence = tmp_path / "evidence"
    make_runtime_sqlite(local_path)
    local = sqlite3.connect(local_path)
    try:
        local.execute("CREATE TABLE source_archive__audit(id TEXT PRIMARY KEY,payload TEXT NOT NULL)")
        local.execute("INSERT INTO source_archive__audit VALUES ('audit-1','complete-source-row')")
        local.commit()
    finally:
        local.close()
    fake_libsql(monkeypatch, remote_path)

    result = import_to_turso(local_path, evidence)

    assert result["verified"] is True
    remote = sqlite3.connect(remote_path)
    try:
        assert remote.execute("SELECT count(*) FROM brain_events").fetchone()[0] == 1
        assert remote.execute("SELECT payload FROM source_archive__audit").fetchone()[0] == "complete-source-row"
    finally:
        remote.close()
    assert (evidence / "turso_destination_integrity.json").is_file()
    assert (evidence / "turso_import_verification.json").is_file()


def test_import_is_idempotent_when_remote_is_already_equivalent(tmp_path, monkeypatch):
    local_path = tmp_path / "local.sqlite"
    remote_path = tmp_path / "remote.sqlite"
    make_runtime_sqlite(local_path)
    make_runtime_sqlite(remote_path)
    fake_libsql(monkeypatch, remote_path)

    result = import_to_turso(local_path, tmp_path / "evidence")

    assert result["verified"] is True
    assert result["table_actions"]["brain_events"] == "already_equivalent"
    remote = sqlite3.connect(remote_path)
    try:
        assert remote.execute("SELECT count(*) FROM brain_events").fetchone()[0] == 1
    finally:
        remote.close()


def test_nonempty_non_equivalent_remote_fails_before_importing_local_rows(tmp_path, monkeypatch):
    local_path = tmp_path / "local.sqlite"
    remote_path = tmp_path / "remote.sqlite"
    make_runtime_sqlite(local_path, event_id="00000000-0000-0000-0000-000000000001")
    make_runtime_sqlite(remote_path, event_id="00000000-0000-0000-0000-000000000999")
    fake_libsql(monkeypatch, remote_path)

    with pytest.raises(RuntimeError, match="non-equivalent data"):
        import_to_turso(local_path, tmp_path / "evidence")

    remote = sqlite3.connect(remote_path)
    try:
        ids = [row[0] for row in remote.execute("SELECT id FROM brain_events").fetchall()]
        assert ids == ["00000000-0000-0000-0000-000000000999"]
    finally:
        remote.close()


def test_snapshot_verifiers_preserve_exact_bytes(tmp_path):
    database = tmp_path / "brain.sqlite"
    make_runtime_sqlite(database)
    before = database.read_bytes()
    result = verify_existing_sqlite(database, tmp_path / "evidence")
    assert result["verified"]
    assert snapshot_replay(database)[0] == 1
    assert database.read_bytes() == before


def test_incomplete_snapshot_is_not_bootstrapped(tmp_path):
    database = tmp_path / "incomplete.sqlite"
    with sqlite3.connect(database) as connection:
        connection.execute("CREATE TABLE unrelated (id INTEGER)")
    before = database.read_bytes()
    with pytest.raises(RuntimeError, match="required runtime table missing"):
        verify_existing_sqlite(database, tmp_path / "evidence")
    assert database.read_bytes() == before
    assert not (tmp_path / "evidence").exists()


def test_snapshot_with_missing_permanent_identity_fails_without_repair(tmp_path):
    database = tmp_path / "brain.sqlite"
    make_runtime_sqlite(database)
    with sqlite3.connect(database) as connection:
        connection.execute("DELETE FROM brain_event_ids")
    before = database.read_bytes()
    with pytest.raises(RuntimeError, match="permanent counts do not match replay"):
        snapshot_replay(database)
    assert database.read_bytes() == before


def test_snapshot_with_sidecar_is_rejected_without_writes(tmp_path):
    database = tmp_path / "brain.sqlite"
    make_runtime_sqlite(database)
    sidecar = Path(str(database) + "-wal")
    sidecar.write_bytes(b"unverified WAL")
    before = database.read_bytes()
    with pytest.raises(RuntimeError, match="snapshot has sidecars"):
        verify_existing_sqlite(database, tmp_path / "evidence")
    assert database.read_bytes() == before
    assert sidecar.read_bytes() == b"unverified WAL"


def test_snapshot_evidence_output_cannot_overwrite_snapshot(tmp_path):
    database = tmp_path / "sqlite_full_integrity.json"
    make_runtime_sqlite(database)
    before = database.read_bytes()
    with pytest.raises(RuntimeError, match="must not overwrite"):
        verify_existing_sqlite(database, tmp_path)
    assert database.read_bytes() == before


def test_legacy_conversion_derives_indexes_only_when_both_absent(tmp_path):
    database = tmp_path / "brain.sqlite"
    make_runtime_sqlite(database)
    with sqlite3.connect(database) as connection:
        connection.execute("DELETE FROM brain_event_ids")
        connection.execute("DELETE FROM brain_event_type_counts")
        initialize_legacy_ledger(connection, {"brain_events"})
    assert snapshot_replay(database)[0] == 1


def test_partial_legacy_indexes_require_reconciliation(tmp_path):
    database = tmp_path / "brain.sqlite"
    make_runtime_sqlite(database)
    with sqlite3.connect(database) as connection:
        with pytest.raises(RuntimeError, match="explicit reconciliation"):
            initialize_legacy_ledger(connection, {"brain_events", "brain_event_ids"})


def test_signed_cognitive_checkpoint_rejects_mutation_and_preserves_snapshot(tmp_path):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from tools.verify_cognitive_checkpoint import sign_checkpoint, verify_checkpoint

    path = tmp_path / "signed.sqlite"
    make_runtime_sqlite(path)
    key = Ed25519PrivateKey.generate()
    before = path.read_bytes()
    signed = sign_checkpoint(path, key, sequence=1)
    anchor = signed["checkpoint_sha256"]
    assert verify_checkpoint(path, signed, key.public_key(), expected_checkpoint_sha256=anchor) == signed["manifest"]
    assert path.read_bytes() == before
    with sqlite3.connect(path) as conn:
        conn.execute("UPDATE brain_events SET payload='{}'")
    altered = path.read_bytes()
    with pytest.raises(ValueError, match="signed snapshot content mismatch"):
        verify_checkpoint(path, signed, key.public_key(), expected_checkpoint_sha256=anchor)
    assert path.read_bytes() == altered


def test_checkpoint_rejects_wrong_key_and_old_signed_state(tmp_path):
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from tools.verify_cognitive_checkpoint import sign_checkpoint, verify_checkpoint

    path = tmp_path / "rollback.sqlite"
    make_runtime_sqlite(path)
    key = Ed25519PrivateKey.generate()
    old = sign_checkpoint(path, key, sequence=1)
    new = sign_checkpoint(path, key, sequence=2, previous=old["checkpoint_sha256"])
    with pytest.raises(ValueError, match="anchor mismatch"):
        verify_checkpoint(path, old, key.public_key(), expected_checkpoint_sha256=new["checkpoint_sha256"])
    with pytest.raises(InvalidSignature):
        verify_checkpoint(path, new, Ed25519PrivateKey.generate().public_key(),
                          expected_checkpoint_sha256=new["checkpoint_sha256"])


def test_independent_cognitive_comparison_detects_projection_change(tmp_path):
    import shutil
    from tools.verify_cognitive_checkpoint import compare_snapshots

    first, second = tmp_path / "first.sqlite", tmp_path / "second.sqlite"
    make_runtime_sqlite(first)
    shutil.copyfile(first, second)
    assert compare_snapshots(first, second)["logical_state_equal"]
    with sqlite3.connect(second) as conn:
        conn.execute("INSERT INTO sources(id,key,authority_score) VALUES ('x','source',.8)")
    result = compare_snapshots(first, second)
    assert result["canonical_replay_equal"]
    assert not result["logical_state_equal"]
    assert result["different_tables"] == ["sources"]
    assert not result["behavioral_equivalence_certified"]


def test_independent_replay_equivalence_survives_archive_compaction(tmp_path):
    import shutil
    from datetime import datetime, timezone
    from brain.adapters.turso import TursoDatabase, TursoEventStore
    from tools.verify_cognitive_checkpoint import compare_snapshots

    first, second = tmp_path / "hot.sqlite", tmp_path / "archived.sqlite"
    make_runtime_sqlite(first)
    shutil.copyfile(first, second)
    db = TursoDatabase(str(second))
    try:
        assert TursoEventStore(db).compact_before(datetime(2027, 1, 1, tzinfo=timezone.utc))["compacted"] == 1
    finally:
        db.close()
    result = compare_snapshots(first, second)
    assert result["logical_state_equal"] and result["canonical_replay_equal"]
    assert not result["physical_snapshot_equal"]


def test_independent_replay_rejects_wrong_permanent_timestamp(tmp_path):
    from tools.verify_cognitive_checkpoint import snapshot_manifest

    path = tmp_path / "bad-index.sqlite"
    make_runtime_sqlite(path)
    with sqlite3.connect(path) as conn:
        conn.execute("UPDATE brain_event_ids SET occurred_at='2025-01-01T00:00:00+00:00'")
    with pytest.raises(ValueError, match="timestamp or counter mismatch"):
        snapshot_manifest(path)


def test_checkpoint_requires_learning_schema_without_repair(tmp_path):
    from tools.verify_cognitive_checkpoint import snapshot_manifest

    path = tmp_path / "missing-learning.sqlite"
    make_runtime_sqlite(path)
    with sqlite3.connect(path) as conn:
        conn.execute("DROP TABLE brain_learning_adaptation")
    before = path.read_bytes()
    with pytest.raises(ValueError, match="missing required cognitive tables"):
        snapshot_manifest(path)
    assert path.read_bytes() == before
