from datetime import timedelta
from uuid import uuid4
import sqlite3

import pytest

from brain.adapters.turso import TursoDatabase
from brain.adapters.turso_brain_store import TursoBrainStore
from brain.adapters.turso_learning_store import TursoEdgeStore, TursoPredictionStore, TursoAttributionStore
from brain.domain import Edge, Outcome, utcnow
from brain.learning import LearningService
from tools.verify_graph_reconstruction import verify_graph


def make_graph(path, *, prune=False):
    db = TursoDatabase(str(path))
    try:
        store = TursoBrainStore(db=db)
        edge = Edge(uuid4(), uuid4(), "supports", weight=.01 if prune else .5)
        first = store.assert_graph_edge(edge, operation_id=uuid4())
        learning = LearningService(store.event_store, predictions=TursoPredictionStore(db),
                                   edges=TursoEdgeStore(db), attributions=TursoAttributionStore(db))
        outcome = Outcome(uuid4(), -1.0 if prune else 1.0, 1.0 if prune else 0.0,
                          0.0 if prune else 1.0, legal_risk=1.0 if prune else 0.0,
                          edge_ids=[edge.id])
        learning.record_outcome(outcome)
        return edge.id, first
    finally:
        db.close()


@pytest.mark.parametrize("prune", [False, True])
def test_independent_graph_reconstruction_and_archive_equivalence(tmp_path, prune):
    path = tmp_path / "graph.sqlite"
    make_graph(path, prune=prune)
    before = path.read_bytes()
    report = verify_graph(path)
    assert report["status"] == "consistent", report
    assert report["versioned_relationships"] == 1
    assert report["retired_relationships"] == int(prune)
    assert not report["external_factual_accuracy_certified"]
    assert path.read_bytes() == before
    db = TursoDatabase(str(path))
    try:
        TursoBrainStore(db=db).event_store.compact_before(utcnow() + timedelta(seconds=1))
    finally:
        db.close()
    assert verify_graph(path) == report


@pytest.mark.parametrize("sql,code", [
    ("UPDATE graph_edges SET confidence=.99", "edge_projection_mismatch"),
    ("DELETE FROM brain_graph_edge_identity", "permanent_head_mismatch"),
    ("UPDATE brain_graph_operations SET request_sha256='bad'", "assertion_receipt_mismatch"),
    ("DELETE FROM rewire_events", "rewire_record_mismatch"),
    ("DELETE FROM brain_learning_receipts", "learning_receipt_mismatch"),
])
def test_independent_graph_reconstruction_detects_divergence(tmp_path, sql, code):
    path = tmp_path / "graph.sqlite"
    make_graph(path)
    with sqlite3.connect(path) as conn:
        conn.execute(sql)
    before = path.read_bytes()
    result = verify_graph(path)
    assert result["status"] == "inconsistent"
    assert code in {item["code"] for item in result["errors"]}
    assert path.read_bytes() == before


def test_unversioned_relationship_is_gap_not_reconstructed_truth(tmp_path):
    path = tmp_path / "legacy.sqlite"
    db = TursoDatabase(str(path))
    db.close()
    identity = str(uuid4())
    with sqlite3.connect(path) as conn:
        conn.execute(
            "INSERT INTO graph_edges(id,source_id,target_id,relation,weight,confidence,updated_at) "
            "VALUES (?,?,?,?,?,?,?)",
            (identity, str(uuid4()), str(uuid4()), "supports", .5, .5, utcnow().isoformat()),
        )
    before = path.read_bytes()
    result = verify_graph(path)
    assert result["status"] == "incomplete"
    assert result["historical_gaps"] == [{"code": "unversioned_relationship", "identity": identity}]
    assert result["versioned_relationships"] == 0
    assert path.read_bytes() == before
