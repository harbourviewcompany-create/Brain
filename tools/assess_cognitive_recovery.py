"""Read-only, independent cognitive ownership assessment of an offline snapshot.

This is evidence for an authorized recovery decision, not a takeover tool.
Absence of durable effects does not prove a process is dead.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from collections import defaultdict
from pathlib import Path
from uuid import UUID

if __package__:
    from tools.railway_turso_migration import open_immutable_sqlite
    from tools.verify_cognitive_checkpoint import independent_events, strict_json, digest
else:
    from railway_turso_migration import open_immutable_sqlite
    from verify_cognitive_checkpoint import independent_events, strict_json, digest


def rows(conn, query):
    cursor = conn.execute(query)
    return [dict(zip((c[0] for c in cursor.description), row, strict=True))
            for row in cursor]


def assess(conn):
    events = independent_events(conn)
    by_id = {e["id"]: e for e in events}
    by_cycle = defaultdict(list)
    observations = defaultdict(list)
    for event in events:
        if event["correlation_id"] is not None:
            by_cycle[event["correlation_id"]].append(event)
        if event["event_type"] == "observation.received":
            metadata = event["payload"].get("metadata", {})
            if isinstance(metadata, dict) and "inbox_id" in metadata:
                key = str(UUID(metadata["inbox_id"]))
                attempt = metadata.get("claim_attempt")
                if type(attempt) is not int or attempt < 1:
                    raise ValueError("invalid canonical claim attempt")
                observations[key].append((attempt, event))
    owners = rows(conn, "SELECT generation,owner,acquired_at FROM brain_cognition_owner WHERE singleton=1")
    if len(owners) != 1:
        raise ValueError("missing cognitive owner")
    owner = owners[0]
    if (type(owner["generation"]) is not int or owner["generation"] < 0
            or (owner["owner"] is None) != (owner["acquired_at"] is None)):
        raise ValueError("invalid cognitive owner state")
    inbox = rows(conn, "SELECT id,status,attempts FROM brain_sensory_inbox ORDER BY id")
    journals = {row["inbox_id"]: row for row in rows(
        conn, "SELECT inbox_id,cycle_id,claim_attempt,result FROM brain_cognitive_cycle_journal")}
    inbox_ids = {row["id"] for row in inbox}
    findings = []
    for key in sorted((set(journals) | set(observations)) - inbox_ids):
        findings.append({"inbox_id": key, "classification": "orphan_history"})
    for item in inbox:
        key, attempt, state = item["id"], item["attempts"], item["status"]
        history = observations.get(key, [])
        journal = journals.get(key)
        classification = "unclaimed_pending"
        cycle_id = None
        if state == "completed" and journal is not None:
            cycle_id = journal["cycle_id"]
            result = strict_json(journal["result"])
            ids = result["event_ids"]
            linked = [by_id.get(event_id) for event_id in ids]
            cycle_events = by_cycle[cycle_id]
            obs = [event for number, event in history if number == attempt]
            markers = [e for e in cycle_events if e["event_type"] == "cycle.completed"]
            prediction_ids = result.get("prediction_ids", [])
            forecast_events = [e for e in linked if e is not None and e["event_type"] == "prediction.created"]
            # Legacy completed journals can lack forecast IDs. Never infer
            # missing forecasts or post-cycle effects from a core receipt.
            scoped = all(e is not None and (e["correlation_id"] == cycle_id
                         or (e["event_type"] == "prediction.created"
                             and e["aggregate_id"] in prediction_ids
                             and e["payload"].get("metadata", {}).get("cycle_id") == cycle_id))
                         for e in linked)
            valid = (
                journal["claim_attempt"] == attempt and result["cycle_id"] == cycle_id
                and len(ids) == len(set(ids)) and scoped
                and len(history) == 1 and len(obs) == 1 and len(markers) == 1
                and obs[0]["correlation_id"] == cycle_id
                and obs[0]["aggregate_id"] == result["observation_id"]
                and obs[0]["id"] in ids and markers[0]["id"] in ids
                and markers[0]["aggregate_id"] == cycle_id
                and all(markers[0]["payload"].get(name) == result[name]
                        for name in ("observation_id", "evidence_id", "belief_id"))
                and all(e["id"] in ids for e in cycle_events)
                and sorted(e["aggregate_id"] for e in forecast_events) == sorted(prediction_ids)
                and markers[0]["payload"].get("prediction_ids", []) == prediction_ids
                and all(sum(e["event_type"] == kind and e["aggregate_id"] == result[name]
                            for e in cycle_events) == 1 for kind, name in
                        (("evidence.created", "evidence_id"), ("belief.updated", "belief_id")))
            )
            classification = "core_commit_evidence_consistent" if valid else "inconsistent_completed_claim"
        elif journal is not None or history:
            classification = "ambiguous_claim_with_history"
        elif state in ("processing", "failed"):
            classification = "unresolved_no_observed_core_effects"
        elif state != "pending" or attempt != 0:
            classification = "unresolved_claim_state"
        findings.append({"inbox_id": key, "attempt": attempt, "status": state,
                         "cycle_id": cycle_id, "classification": classification})
    unresolved = [row for row in findings if row["classification"] not in
                  ("unclaimed_pending", "core_commit_evidence_consistent")]
    return {
        "contract": "brain-cognitive-recovery-assessment-v1",
        "ledger_sha256": digest(events), "event_count": len(events),
        "owner_held": owner["owner"] is not None, "owner_generation": owner["generation"],
        "owner_token_sha256": digest(owner["owner"]) if owner["owner"] is not None else None,
        "claims": findings, "unresolved_claim_count": len(unresolved),
        "core_receipt_scope_only": True,
        "external_executor_termination_verified": False,
        "automatic_recovery_authorized": False,
        "release_or_replay_authorized": False,
    }


def verify_recovery(path: Path):
    with open_immutable_sqlite(path) as conn:
        report = assess(conn)
        with path.open("rb") as handle:
            report["snapshot_sha256"] = hashlib.file_digest(handle, "sha256").hexdigest()
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path)
    args = parser.parse_args()
    print(json.dumps(verify_recovery(args.snapshot), indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
