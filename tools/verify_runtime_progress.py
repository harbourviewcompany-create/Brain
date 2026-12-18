"""Privileged isolated operator utility. Never provisions keys or modifies ownership.

Run from repository root with python -m tools.verify_runtime_progress.
Requires configured DB access and a separately pinned worker public key.
"""
from __future__ import annotations

import argparse
import json
import os
import secrets
import time
from datetime import datetime, timezone

from brain.adapters.turso import TursoDatabase
from brain.adapters.turso_cognition import TursoSensoryInbox
from brain.runtime_attestation import MAX_CHALLENGE_SECONDS, verify_checkpoint


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--isolated", action="store_true", required=True,
                        help="Confirm this is an authorized isolated database")
    parser.parse_args()
    public_key = os.environ["BRAIN_EXECUTION_ATTESTATION_PUBLIC_KEY_HEX"]
    if len(bytes.fromhex(public_key)) != 32:
        raise ValueError("invalid pinned Ed25519 public key")
    db = TursoDatabase.from_env()
    try:
        inbox = TursoSensoryInbox(db)
        nonce = secrets.token_hex(32)
        issued = datetime.now(timezone.utc)
        start = time.monotonic()
        baseline = inbox.issue_progress_challenge(nonce)
        while time.monotonic() - start < MAX_CHALLENGE_SECONDS:
            answer = inbox.get_progress_attestation(nonce)
            if answer is not None:
                valid = verify_checkpoint(public_key_hex=public_key, expected_nonce=nonce,
                    expected_generation=baseline["generation"], minimum_sequence=baseline["minimum_sequence"],
                    issued_at=issued, observed_at=datetime.now(timezone.utc), **answer)
                print(json.dumps({"verified": valid, "generation": baseline["generation"],
                                  "receipt": answer["receipt"] if valid else None}))
                return 0 if valid else 1
            time.sleep(0.5)
        print(json.dumps({"verified": False, "reason": "challenge_unanswered_or_expired"}))
        return 1
    finally:
        db.close()


if __name__ == "__main__":
    raise SystemExit(main())
