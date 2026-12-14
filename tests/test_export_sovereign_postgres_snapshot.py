from contextlib import nullcontext
import json
from pathlib import Path

import pytest

from tools.audit_sovereign_snapshots import AuditError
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
    c = FakeConnection([(payload, s["ticks"], s["version"], s["identityDigest"])])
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
    row = (json.dumps(s), s["ticks"], s["version"], s["identityDigest"])
    for c in (FakeConnection([]), FakeConnection([row, row]),
              FakeConnection([row], readonly=False),
              FakeConnection([(row[0], 999, row[2], row[3])])):
        with pytest.raises(AuditError):
            extract(c)
