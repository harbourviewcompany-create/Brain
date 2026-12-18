from contextlib import nullcontext
import json
from pathlib import Path

import pytest

from tools.audit_sovereign_snapshots import AuditError, MAX_BYTES
from tools.export_sovereign_postgres_snapshot import extract, preserve, QUERY
def snapshot():
    return {"version":"1.3.0-sovereign-v5","ticks":12,"processed":12,
            "identityDigest":"private-identity","phase":"wake","focus":None,
            "goals":[],"goalLock":None,"lastDelta":"","lastCycle":None,
            "selfPhase":"observing","sleepPressure":0.1,"stress":0.2,"wm":[],
            **{k:[] for k in ("beliefs","evidence","predictions","outcomes","signals",
                              "contradictions","curiosity","learning","edges")}}


class FakeConnection:
    def __init__(self, rows, readonly=True):
        self.rows, self.readonly, self.commands = rows, readonly, []

    def transaction(self):
        return nullcontext()

    def cursor(self):
        return nullcontext(self)

    def execute(self, query):
        self.commands.append(query)

    def fetchone(self):
        return ("on" if self.readonly else "off",)

    def fetchall(self):
        return self.rows


def test_readonly_export_preserves_exact_payload(tmp_path: Path):
    s = snapshot()
    payload = json.dumps(s)
    c = FakeConnection([(payload, s["ticks"], s["version"], s["identityDigest"], len(payload.encode()))])
    raw = extract(c)
    assert raw == payload.encode()
    assert c.commands[0] == "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"
    assert c.commands[-1] == QUERY
    target = tmp_path / "snapshot.json"
    report = preserve(raw, target)
    assert target.read_bytes() == raw
    assert "private-" not in json.dumps(report)
    assert target.stat().st_mode & 0o077 == 0
    with pytest.raises(FileExistsError):
        preserve(b"other", target)
    assert target.read_bytes() == raw


def test_missing_conflicting_or_writable_transaction_fails_closed():
    s = snapshot()
    payload = json.dumps(s)
    row = (payload, s["ticks"], s["version"], s["identityDigest"], len(payload.encode()))
    for c in (FakeConnection([]), FakeConnection([row, row]),
              FakeConnection([row], readonly=False),
              FakeConnection([(row[0], 999, row[2], row[3], row[4])])):
        with pytest.raises(AuditError):
            extract(c)


def test_server_bound_and_transmission_size_are_fail_closed():
    s = snapshot()
    payload = json.dumps(s, ensure_ascii=False)
    row = (payload, s["ticks"], s["version"], s["identityDigest"], len(payload.encode()))
    assert "octet_length(convert_to(payload::text, 'UTF8'))" in QUERY
    assert str(MAX_BYTES) in QUERY
    for size, value, code in (
        (MAX_BYTES + 1, None, "snapshot_size_limit"),
        (row[4] + 1, payload, "snapshot_size_mismatch"),
        (None, payload, "invalid_snapshot_size"),
    ):
        with pytest.raises(AuditError, match=code):
            extract(FakeConnection([(value, *row[1:4], size)]))
