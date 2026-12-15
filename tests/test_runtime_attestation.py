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
