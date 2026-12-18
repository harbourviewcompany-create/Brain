from __future__ import annotations

import copy
import json
from pathlib import Path

import pytest

from tools.audit_sovereign_snapshots import AuditError, load_snapshot, reconcile


def snapshot() -> dict:
    return {
        "version": "1.3.0-sovereign-v5", "ticks": 12, "processed": 12,
        "identityDigest": "private-identity", "phase": "wake", "focus": None,
        "goals": ["private-goal"], "goalLock": None, "lastDelta": "private-delta",
        "lastCycle": None, "selfPhase": "observing", "sleepPressure": 0.1,
        "stress": 0.2, "wm": ["private-memory"],
        "beliefs": [{"id": "private-belief", "statement": "private-claim"}],
        "evidence": [], "predictions": [], "outcomes": [], "signals": [],
        "contradictions": [], "curiosity": [], "learning": [], "edges": [],
    }


def test_matching_snapshots_never_authorize_cutover() -> None:
    pg = snapshot()
    blob = copy.deepcopy(pg)
    report = reconcile(pg, blob)
    assert report["comparison"] == "identical_snapshot"
    assert report["release_verdict"] == "HOLD"
    assert report["automatic_source_selection"] is False
    assert "private-" not in json.dumps(report)
    assert report["collections"]["beliefs"]["shared_ids"] == 1


def test_same_tick_divergence_and_record_conflicts() -> None:
    pg, blob = snapshot(), snapshot()
    blob["beliefs"][0]["statement"] = "changed"
    blob["beliefs"].append({"id": "extra", "statement": "new"})
    report = reconcile(pg, blob)
    assert report["comparison"] == "divergent_snapshots"
    assert report["postgres"]["ticks"] == report["blob"]["ticks"]
    assert report["collections"]["beliefs"]["shared_id_content_conflicts"] == 1
    assert report["collections"]["beliefs"]["blob_only_ids"] == 1


def test_higher_cycle_count_does_not_select_authority() -> None:
    pg, blob = snapshot(), snapshot()
    blob["ticks"] += 100
    blob["beliefs"] = []
    report = reconcile(pg, blob)
    assert report["release_verdict"] == "HOLD"
    assert report["collections"]["beliefs"]["postgres_only_ids"] == 1


@pytest.mark.parametrize("field,value", [
    ("version", "future-version"), ("ticks", True), ("processed", -1),
    ("beliefs", [{"id": "same"}, {"id": "same"}]),
    ("evidence", [{"id": None}]), ("stress", float("nan")),
    ("goalLock", {"content": "x", "untilTick": -2}),
])
def test_invalid_snapshot_fails_closed(field: str, value: object) -> None:
    pg = snapshot()
    pg[field] = value
    with pytest.raises(AuditError):
        reconcile(pg, snapshot())


def test_missing_export_and_duplicate_json_keys(tmp_path: Path) -> None:
    with pytest.raises(AuditError, match="snapshot_unavailable"):
        load_snapshot(tmp_path / "missing.json")
    path = tmp_path / "duplicate.json"
    path.write_text('{"ticks": 1, "ticks": 2}', encoding="utf-8")
    with pytest.raises(AuditError, match="duplicate_json_key"):
        load_snapshot(path)


def test_order_and_unknown_fields_are_preserved_in_comparison() -> None:
    pg, blob = snapshot(), snapshot()
    pg["goals"] = ["a", "b"]
    blob["goals"] = ["b", "a"]
    assert reconcile(pg, blob)["comparison"] == "divergent_snapshots"
    blob = copy.deepcopy(pg)
    blob["unknown_future_field"] = {"preserved": True}
    assert reconcile(pg, blob)["comparison"] == "divergent_snapshots"


def test_duplicate_nonmap_records_are_reported_not_erased() -> None:
    pg, blob = snapshot(), snapshot()
    pg["learning"] = [{"id": "repeat"}, {"id": "repeat"}, {"kind": "legacy"}]
    report = reconcile(pg, blob)["collections"]["learning"]
    assert report["postgres_count"] == 3
    assert report["postgres_duplicate_ids"] == 1
    assert report["postgres_missing_ids"] == 1
