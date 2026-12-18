"""Operator-held nonce and pinned public key verify cooperative runtime progress.

This is a challenge/response proof of a recent checkpoint by a key holder, not
a guarantee of continuous execution, cognitive correctness, or uncompromised code.
"""
from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from typing import Any

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

CONTRACT = "brain-execution-attestation-v1"
MAX_CHALLENGE_SECONDS = 30
NONCE = re.compile(r"[0-9a-f]{64}")


def _payload(receipt: dict[str, Any]) -> bytes:
    return json.dumps(receipt, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode("ascii")


def valid_nonce(nonce: str) -> bool:
    return isinstance(nonce, str) and NONCE.fullmatch(nonce) is not None


def sign_checkpoint(private_key_hex: str, receipt: dict[str, Any]) -> str:
    key = Ed25519PrivateKey.from_private_bytes(bytes.fromhex(private_key_hex))
    return key.sign(_payload(receipt)).hex()


def _time(value: str) -> datetime:
    result = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if result.tzinfo is None:
        raise ValueError("timezone required")
    return result.astimezone(timezone.utc)


def verify_checkpoint(*, public_key_hex: str, expected_nonce: str,
                      expected_generation: int, minimum_sequence: int,
                      issued_at: datetime, observed_at: datetime,
                      receipt: dict[str, Any], signature: str) -> bool:
    """Verify externally retained inputs; never trust the DB's freshness label."""
    try:
        if not valid_nonce(expected_nonce) or issued_at.tzinfo is None or observed_at.tzinfo is None:
            return False
        if set(receipt) != {"contract", "nonce", "generation", "sequence", "phase", "recorded_at"}:
            return False
        if (receipt["contract"] != CONTRACT or receipt["nonce"] != expected_nonce
                or type(receipt["generation"]) is not int or receipt["generation"] != expected_generation
                or type(receipt["sequence"]) is not int or receipt["sequence"] <= minimum_sequence
                or not isinstance(receipt["phase"], str) or not receipt["phase"]):
            return False
        when = _time(receipt["recorded_at"])
        if not issued_at <= when <= observed_at or not 0 <= (observed_at - issued_at).total_seconds() <= MAX_CHALLENGE_SECONDS:
            return False
        key = Ed25519PublicKey.from_public_bytes(bytes.fromhex(public_key_hex))
        key.verify(bytes.fromhex(signature), _payload(receipt))
        return True
    except (InvalidSignature, ValueError, TypeError, AttributeError, KeyError, OverflowError):
        return False
