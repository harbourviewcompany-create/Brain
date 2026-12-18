from contextlib import nullcontext

import pytest

from tools.audit_sovereign_snapshots import AuditError
from tools.inspect_brain_postgres import inspect, INVENTORY_QUERY, EXTENSIONS_QUERY


class Connection:
    def __init__(self, readonly=True, rows=None):
        self.readonly = readonly
        self.rows = rows if rows is not None else [
            ("public", "beliefs", "r", 50, True, False),
            ("public", "sovereign_snapshot", "r", -1, False, False),
            ("other", "brain_events", "v", -1, False, False),
        ]
        self.commands = []

    def transaction(self):
        return nullcontext()

    def cursor(self):
        return nullcontext(self)

    def execute(self, command):
        self.commands.append(command)

    def fetchone(self):
        return ("on" if self.readonly else "off",)

    def fetchall(self):
        return self.rows if self.commands[-1] == INVENTORY_QUERY else [("pg_cron",)]


def test_catalog_only_inventory():
    conn = Connection()
    report = inspect(conn)
    assert report["expected_public_tables_present"] == ["beliefs", "sovereign_snapshot"]
    assert report["relations"][1]["estimated_rows"] is None
    assert report["scheduler_review_required"] is True
    assert report["source_authority_verified"] is False
    assert report["release_verdict"] == "HOLD"
    assert conn.commands[0] == "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"
    assert conn.commands[-2:] == [INVENTORY_QUERY, EXTENSIONS_QUERY]


def test_inventory_fails_closed():
    with pytest.raises(AuditError, match="readonly_transaction_required"):
        inspect(Connection(readonly=False))
    with pytest.raises(AuditError, match="catalog_inventory_limit"):
        inspect(Connection(rows=[None] * 10001))
