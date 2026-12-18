from datetime import datetime, timedelta, timezone
import secrets

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from brain.adapters.turso import TursoDatabase
from brain.adapters.turso_cognition import SensoryClaimConflict, TursoSensoryInbox
from brain.runtime_attestation import verify_checkpoint


def keypair():
    key = Ed25519PrivateKey.generate()
    private = key.private_bytes(serialization.Encoding.Raw, serialization.PrivateFormat.Raw,
                                serialization.NoEncryption()).hex()
    public = key.public_key().public_bytes(serialization.Encoding.Raw,
                                           serialization.PublicFormat.Raw).hex()
    return private, public


def test_independent_nonce_and_pinned_key_verify_only_fenced_progress(tmp_path, monkeypatch):
    private, public = keypair()
    monkeypatch.setenv("BRAIN_EXECUTION_ATTESTATION_PRIVATE_KEY_HEX", private)
    path = str(tmp_path / "attestation.sqlite")
    a, b = TursoDatabase(path), TursoDatabase(path)
    try:
        worker, verifier = TursoSensoryInbox(a), TursoSensoryInbox(b)
        nonce = secrets.token_hex(32)
        issued = datetime.now(timezone.utc) - timedelta(milliseconds=5)
        baseline = verifier.issue_progress_challenge(nonce)
        assert verifier.get_progress_attestation(nonce) is None
        owner = worker.acquire_execution()
        assert owner[1] == baseline["generation"]
        assert verifier.get_progress_attestation(nonce) is None
        with pytest.raises(SensoryClaimConflict):
            worker.report_progress(("stale", owner[1]), "computing")
        assert verifier.get_progress_attestation(nonce) is None
        worker.report_progress(owner, "checking_queue")
        answer = verifier.get_progress_attestation(nonce)
        observed = datetime.now(timezone.utc)
        kwargs = dict(public_key_hex=public, expected_nonce=nonce,
                      expected_generation=baseline["generation"],
                      minimum_sequence=baseline["minimum_sequence"],
                      issued_at=issued, observed_at=observed, **answer)
        assert verify_checkpoint(**kwargs)
        assert not verify_checkpoint(**{**kwargs, "expected_nonce": secrets.token_hex(32)})
        assert not verify_checkpoint(**{**kwargs, "public_key_hex": keypair()[1]})
        assert not verify_checkpoint(**{**kwargs, "receipt": {**answer["receipt"], "phase": "committed"}})
        assert not verify_checkpoint(**{**kwargs, "observed_at": issued + timedelta(seconds=31)})
        worker.report_progress(owner, "endogenous")
        assert verifier.get_progress_attestation(nonce) == answer
        worker.release_execution(owner)
    finally:
        a.close()
        b.close()


def test_expired_challenge_cannot_be_answered(tmp_path, monkeypatch):
    private, _ = keypair()
    monkeypatch.setenv("BRAIN_EXECUTION_ATTESTATION_PRIVATE_KEY_HEX", private)
    db = TursoDatabase(str(tmp_path / "expired.sqlite"))
    try:
        inbox = TursoSensoryInbox(db)
        nonce = secrets.token_hex(32)
        baseline = inbox.issue_progress_challenge(nonce)
        db.execute("UPDATE brain_execution_challenges SET issued_at='2000-01-01T00:00:00Z' WHERE generation=?",
                   (baseline["generation"],))
        db.commit()
        owner = inbox.acquire_execution()
        inbox.report_progress(owner, "checking_queue")
        assert inbox.get_progress_attestation(nonce) is None
        inbox.release_execution(owner)
    finally:
        db.close()


def test_actual_runtime_separate_process_key_custody(tmp_path, monkeypatch):
    """A verifier with public key only challenges an actual isolated tick."""
    import os
    import subprocess
    import sys
    from pathlib import Path

    private, public = keypair()
    monkeypatch.delenv("BRAIN_EXECUTION_ATTESTATION_PRIVATE_KEY_HEX", raising=False)
    path = str(tmp_path / "separate-process.sqlite")
    db = TursoDatabase(path)
    try:
        verifier = TursoSensoryInbox(db)
        nonce = secrets.token_hex(32)
        issued = datetime.now(timezone.utc) - timedelta(milliseconds=5)
        baseline = verifier.issue_progress_challenge(nonce)
        assert verifier.get_progress_attestation(nonce) is None
        child_env = dict(os.environ, TURSO_DATABASE_URL=path,
                         BRAIN_EXECUTION_ATTESTATION_PRIVATE_KEY_HEX=private)
        child_env.pop("BRAIN_TENANT_MODE", None)
        script = """
from types import SimpleNamespace
from apps.api.turso_runtime import configure_api_module
api = SimpleNamespace()
store = configure_api_module(api)
api.heartbeat.auto_predict = False
api.heartbeat.perceive(content='isolated fixture', claim='fixture claim', source_key='fixture')
result = api.heartbeat.tick()
assert result['processed_this_call'] == 1
store.event_store.db.close()
"""
        result = subprocess.run([sys.executable, "-c", script], env=child_env,
                                cwd=Path(__file__).resolve().parents[1],
                                capture_output=True, text=True, timeout=25)
        assert result.returncode == 0, result.stderr[-2000:]
        assert "BRAIN_EXECUTION_ATTESTATION_PRIVATE_KEY_HEX" not in os.environ
        answer = verifier.get_progress_attestation(nonce)
        assert answer is not None
        assert verify_checkpoint(public_key_hex=public, expected_nonce=nonce,
            expected_generation=baseline["generation"], minimum_sequence=baseline["minimum_sequence"],
            issued_at=issued, observed_at=datetime.now(timezone.utc), **answer)
        assert verifier.observe_execution()["progress"]["state"] == "released"
        # The historical signed receipt cannot establish a new run's liveness.
        next_nonce = secrets.token_hex(32)
        next_baseline = verifier.issue_progress_challenge(next_nonce)
        assert next_baseline["generation"] > baseline["generation"]
        assert verifier.get_progress_attestation(next_nonce) is None
        assert not verify_checkpoint(public_key_hex=public, expected_nonce=next_nonce,
            expected_generation=next_baseline["generation"], minimum_sequence=next_baseline["minimum_sequence"],
            issued_at=issued, observed_at=datetime.now(timezone.utc), **answer)
    finally:
        db.close()


def test_abandoned_worker_does_not_answer_new_challenge(tmp_path, monkeypatch):
    import os
    import subprocess
    import sys
    from pathlib import Path

    private, _ = keypair()
    monkeypatch.delenv("BRAIN_EXECUTION_ATTESTATION_PRIVATE_KEY_HEX", raising=False)
    path = str(tmp_path / "abandoned.sqlite")
    db = TursoDatabase(path)
    try:
        child_env = dict(os.environ, TURSO_DATABASE_URL=path,
                         BRAIN_EXECUTION_ATTESTATION_PRIVATE_KEY_HEX=private)
        # Simulate an abrupt worker termination after durable progress,
        # without releasing its reservation or running a shutdown handler.
        script = """
import os
from brain.adapters.turso import TursoDatabase
from brain.adapters.turso_cognition import TursoSensoryInbox
db = TursoDatabase.from_env()
inbox = TursoSensoryInbox(db)
owner = inbox.acquire_execution()
assert owner is not None
inbox.report_progress(owner, 'checking_queue')
os._exit(0)
"""
        result = subprocess.run([sys.executable, "-c", script], env=child_env,
                                cwd=Path(__file__).resolve().parents[1],
                                capture_output=True, text=True, timeout=20)
        assert result.returncode == 0, result.stderr[-2000:]
        verifier = TursoSensoryInbox(db)
        state = verifier.observe_execution()
        assert state["held"]
        nonce = secrets.token_hex(32)
        baseline = verifier.issue_progress_challenge(nonce)
        assert baseline["minimum_sequence"] == state["progress"]["sequence"]
        assert verifier.get_progress_attestation(nonce) is None
        assert verifier.acquire_execution() is None
        # Controlled timestamp fault injection, not a real 30-second wait.
        db.execute("UPDATE brain_execution_progress SET recorded_at='2000-01-01T00:00:00Z' WHERE generation=?",
                   (baseline["generation"],))
        db.commit()
        assert verifier.observe_execution()["progress"]["state"] == "stale_checkpoint"
        assert verifier.get_progress_attestation(nonce) is None
    finally:
        db.close()
