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


@pytest.mark.parametrize("prune", [False, True])
def test_certified_checkpoint_reexecutes_graph_gate_and_preserves_bytes(tmp_path, prune):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from tools.verify_cognitive_checkpoint import certify_checkpoint, verify_certified_checkpoint

    path = tmp_path / "certified.sqlite"
    make_graph(path, prune=prune)
    before = path.read_bytes()
    key = Ed25519PrivateKey.generate()
    cert = certify_checkpoint(path, key, sequence=1)
    manifest = verify_certified_checkpoint(
        path, cert, key.public_key(), expected_checkpoint_sha256=cert["checkpoint_sha256"],
    )
    assert manifest["graph_reconstruction"] == verify_graph(path)
    assert manifest["graph_reconstruction"]["retired_relationships"] == int(prune)
    assert manifest["scope"] == "supported_graph_structural_consistency_only"
    assert not manifest["graph_reconstruction"]["external_factual_accuracy_certified"]
    assert path.read_bytes() == before


@pytest.mark.parametrize("status", ["incomplete", "inconsistent"])
def test_graph_certification_blocks_gaps_and_divergence_but_preserves_forensic_attestation(tmp_path, status):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from tools.verify_cognitive_checkpoint import certify_checkpoint, sign_checkpoint, verify_checkpoint

    path = tmp_path / "blocked.sqlite"
    make_graph(path)
    with sqlite3.connect(path) as conn:
        if status == "inconsistent":
            conn.execute("UPDATE graph_edges SET confidence=.99")
        else:
            conn.execute("INSERT INTO graph_nodes(id,kind,node_key) VALUES (?,'entity','legacy')", (str(uuid4()),))
    before = path.read_bytes()
    key = Ed25519PrivateKey.generate()
    assert verify_graph(path)["status"] == status
    with pytest.raises(ValueError, match="graph certification blocked: " + status):
        certify_checkpoint(path, key, sequence=1)
    attestation = sign_checkpoint(path, key, sequence=1)
    assert verify_checkpoint(path, attestation, key.public_key(),
                             expected_checkpoint_sha256=attestation["checkpoint_sha256"]) == attestation["manifest"]
    assert path.read_bytes() == before


def test_forensic_signature_cannot_be_used_as_graph_certificate(tmp_path):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from tools.verify_cognitive_checkpoint import (
        certify_checkpoint, sign_checkpoint, verify_checkpoint, verify_certified_checkpoint,
    )

    path = tmp_path / "downgrade.sqlite"
    make_graph(path)
    key = Ed25519PrivateKey.generate()
    plain = sign_checkpoint(path, key, sequence=1)
    cert = certify_checkpoint(path, key, sequence=1)
    with pytest.raises(ValueError, match="graph checkpoint certificate required"):
        verify_certified_checkpoint(path, plain, key.public_key(),
                                    expected_checkpoint_sha256=plain["checkpoint_sha256"])
    with pytest.raises(ValueError, match="use verify-certified"):
        verify_checkpoint(path, cert, key.public_key(),
                          expected_checkpoint_sha256=cert["checkpoint_sha256"])


def test_certified_verifier_rejects_even_validly_signed_false_graph_report(tmp_path):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from tools.verify_cognitive_checkpoint import certify_checkpoint, digest, encode, verify_certified_checkpoint

    path = tmp_path / "false-report.sqlite"
    make_graph(path)
    key = Ed25519PrivateKey.generate()
    cert = certify_checkpoint(path, key, sequence=1)
    cert["manifest"]["graph_reconstruction"]["versioned_relationships"] += 1
    cert["checkpoint_sha256"] = digest(cert["manifest"])
    cert["signature"] = key.sign(encode(cert["manifest"])).hex()
    with pytest.raises(ValueError, match="signed graph reconstruction mismatch"):
        verify_certified_checkpoint(path, cert, key.public_key(),
                                    expected_checkpoint_sha256=cert["checkpoint_sha256"])


def test_certified_checkpoint_rejects_rollback_and_post_signing_graph_mutation(tmp_path):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from tools.verify_cognitive_checkpoint import certify_checkpoint, verify_certified_checkpoint

    path = tmp_path / "rollback.sqlite"
    make_graph(path)
    key = Ed25519PrivateKey.generate()
    first = certify_checkpoint(path, key, sequence=1)
    second = certify_checkpoint(path, key, sequence=2, previous=first["checkpoint_sha256"])
    with pytest.raises(ValueError, match="anchor mismatch"):
        verify_certified_checkpoint(path, first, key.public_key(),
                                    expected_checkpoint_sha256=second["checkpoint_sha256"])
    with sqlite3.connect(path) as conn:
        conn.execute("UPDATE graph_edges SET confidence=.99")
    before = path.read_bytes()
    with pytest.raises(ValueError, match="graph certification blocked: inconsistent"):
        verify_certified_checkpoint(path, second, key.public_key(),
                                    expected_checkpoint_sha256=second["checkpoint_sha256"])
    assert path.read_bytes() == before
