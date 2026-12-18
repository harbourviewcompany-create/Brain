"""Independent read-only graph reconstruction from canonical SQLite history.

The graph writer and runtime projectors are deliberately not imported.
Historical gaps and contradictory records are separate outcomes. A structurally
consistent graph does not establish factual truth or externally anchored integrity.
"""
from __future__ import annotations

import argparse
from collections import defaultdict
from hashlib import sha256
import json
from math import isfinite
from pathlib import Path
from uuid import NAMESPACE_URL, UUID, uuid5

if __package__:
    from tools.railway_turso_migration import open_immutable_sqlite
    from tools.verify_cognitive_checkpoint import independent_events, strict_json, timestamp
else:
    from railway_turso_migration import open_immutable_sqlite
    from verify_cognitive_checkpoint import independent_events, strict_json, timestamp


EDGE_TYPES = {"graph.edge_asserted.v1", "graph.edge_learned.v1"}
REQUIRED = {"graph_edges", "graph_nodes", "brain_graph_edge_identity", "brain_graph_operations",
            "brain_learning_receipts", "attribution_records", "rewire_events", "evidence"}


def fingerprint(value):
    # Published graph revision contract: ASCII-escaped, sorted compact JSON.
    return sha256(json.dumps(value, sort_keys=True, separators=(",", ":"),
                             allow_nan=False).encode()).hexdigest()


def token(identity, number, state):
    return fingerprint({"contract": "brain-graph-revision-v1", "edge_id": identity,
                        "revision_number": number, "state": state})


def rows(conn, query):
    cursor = conn.execute(query)
    keys = [col[0] for col in cursor.description]
    return [dict(zip(keys, row, strict=True)) for row in cursor]


def edge_state(record):
    return {"id": record["id"], "source": record["source_id"], "target": record["target_id"],
            "relation": record["relation"], "weight": float(record["weight"]),
            "confidence": float(record["confidence"]),
            "evidence_ids": sorted(strict_json(record["evidence_ids"])),
            "updated_at": timestamp(record["updated_at"])}


def validate_state(value, identity):
    if value is None:
        return
    if set(value) != {"id", "source", "target", "relation", "weight", "confidence", "evidence_ids", "updated_at"}:
        raise ValueError("invalid graph state fields")
    if value["id"] != identity or str(UUID(identity)) != identity:
        raise ValueError("invalid relationship identity")
    for field in ("source", "target"):
        if str(UUID(value[field])) != value[field]:
            raise ValueError("invalid endpoint")
    if not isinstance(value["relation"], str) or not value["relation"].strip():
        raise ValueError("invalid relation")
    for field in ("weight", "confidence"):
        x = value[field]
        if type(x) not in (int, float) or not isfinite(x) or not 0 <= x <= 1:
            raise ValueError("invalid graph metric")
    links = value["evidence_ids"]
    if not isinstance(links, list) or links != sorted(set(links)) or any(str(UUID(x)) != x for x in links):
        raise ValueError("invalid evidence links")
    if timestamp(value["updated_at"]) != value["updated_at"]:
        raise ValueError("noncanonical graph timestamp")


def reconstruct(conn):
    names = {x[0] for x in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if REQUIRED - names:
        raise ValueError("missing graph verification tables: " + ", ".join(sorted(REQUIRED - names)))
    history = independent_events(conn)
    event_by_id = {event["id"]: event for event in history}
    live = {r["id"]: edge_state(r) for r in rows(conn, "SELECT * FROM graph_edges")}
    heads = {r["edge_id"]: r for r in rows(conn, "SELECT * FROM brain_graph_edge_identity")}
    nodes = {r["id"]: {"id": r["id"], "kind": r["kind"], "key": r["node_key"],
                      "properties": strict_json(r["properties"])}
             for r in rows(conn, "SELECT * FROM graph_nodes")}
    evidence = {r[0] for r in conn.execute("SELECT id FROM evidence")}
    assertions = {r["operation_id"]: r for r in rows(conn, "SELECT * FROM brain_graph_operations")}
    receipts = {r["outcome_id"]: r for r in rows(conn, "SELECT * FROM brain_learning_receipts")}
    attributions = {r["id"]: r for r in rows(conn, "SELECT * FROM attribution_records")}
    rewires = {r["id"]: r for r in rows(conn, "SELECT * FROM rewire_events")}
    chains = defaultdict(list)
    legacy_edges, verified_nodes = set(), {}
    used_assertions, used_rewires, learned_ids = set(), set(), set()
    errors, gaps = [], []

    def issue(target, code, identity):
        target.append({"code": code, "identity": identity})

    def check(condition, code, identity):
        if not condition:
            issue(errors, code, identity)

    for event in history:
        kind, identity, record = event["event_type"], event["aggregate_id"], event["payload"]
        if kind == "graph.edge_rewired":
            # The older partial rewire format cannot reconstruct full state.
            legacy_edges.add(identity)
            continue
        if kind == "graph.node_asserted.v1":
            value = record["current"]
            check(event["aggregate_type"] == "node" and value["id"] == identity,
                  "node_event_identity", identity)
            check(identity not in verified_nodes or verified_nodes[identity] == value,
                  "conflicting_node_history", identity)
            verified_nodes[identity] = value
            continue
        if kind not in EDGE_TYPES:
            if kind.startswith("graph."):
                issue(gaps, "unsupported_graph_event", event["id"])
            continue
        check(event["aggregate_type"] == "edge", "edge_aggregate_type", event["id"])
        check(record.get("event_id") == event["id"], "embedded_event_identity", event["id"])
        if kind == "graph.edge_asserted.v1":
            operation = record["operation_id"]
            receipt = assertions.get(operation)
            expected_event = str(uuid5(NAMESPACE_URL, f"brain:graph:assertion:v1:{operation}"))
            check(expected_event == event["id"] and event["correlation_id"] == operation,
                  "assertion_event_link", operation)
            check(receipt is not None and receipt["event_id"] == event["id"]
                  and receipt["request_sha256"] == record["request_sha256"]
                  and strict_json(receipt["result"]) == record,
                  "assertion_receipt_mismatch", operation)
            used_assertions.add(operation)
            for snapshot in record["nodes"]:
                node_id = snapshot["id"]
                value = {k: v for k, v in snapshot.items() if k != "created"}
                check(nodes.get(node_id) == value, "node_projection_mismatch", node_id)
                if snapshot["created"]:
                    check(node_id not in verified_nodes or verified_nodes[node_id] == value,
                          "conflicting_node_history", node_id)
                    verified_nodes[node_id] = value
        else:
            outcome = record["outcome_id"]
            receipt = receipts.get(outcome)
            attr = attributions.get(record["attribution_id"])
            rewire = rewires.get(record["rewire_event_id"])
            expected_event = str(uuid5(NAMESPACE_URL, f"brain:graph:learning:v1:{outcome}:{identity}"))
            check(event["id"] == expected_event and event["correlation_id"] == outcome
                  and record["edge_id"] == identity, "learning_event_link", event["id"])
            check(receipt is not None and event["id"] in strict_json(receipt["event_ids"])
                  and record in strict_json(receipt["result"]).get("graph_transitions_v1", []),
                  "learning_receipt_mismatch", event["id"])
            check(attr is not None and attr["outcome_id"] == outcome
                  and attr["prediction_id"] == record["prediction_id"],
                  "learning_attribution_mismatch", event["id"])
            check(rewire is not None and rewire["target_id"] == identity
                  and rewire["operation"] == record["operation"] and rewire["reason"] == record["reason"]
                  and strict_json(rewire["previous"]).get("weight") == record["previous"]["weight"]
                  and strict_json(rewire["current"]).get("weight") ==
                  (record["current"]["weight"] if record["current"] else 0),
                  "rewire_record_mismatch", event["id"])
            used_rewires.add(record["rewire_event_id"])
            learned_ids.add(event["id"])
            previous, current = record["previous"], record["current"]
            check(previous is not None and (current is None or
                  (previous["confidence"] == current["confidence"]
                   and previous["evidence_ids"] == current["evidence_ids"])),
                  "reward_changed_factual_state", event["id"])
            check(record["knowledge_status"] == "utility_adjustment_not_factual_verification",
                  "learning_epistemic_status", event["id"])
            if record.get("context_evidence_id") is not None:
                check(record["context_evidence_id"] in evidence, "missing_learning_context_evidence", event["id"])
        if "revision_number" in record:
            chains[identity].append(event)
        else:
            legacy_edges.add(identity)

    reconstructed = {}
    for identity, chain in sorted(chains.items()):
        chain.sort(key=lambda e: e["payload"]["revision_number"])
        first = chain[0]["payload"]
        state = first["previous"]
        previous_revision = fingerprint(state) if state is not None else None
        previous_event = None
        if state is not None:
            issue(gaps, "unversioned_origin", identity)
        elif identity in legacy_edges:
            # Full-state learning also emits the old partial rewire; a
            # matching durable rewire alone is not a pre-versioned origin.
            old_full = any(e["aggregate_id"] == identity and e["event_type"] in EDGE_TYPES
                           and "revision_number" not in e["payload"] for e in history)
            if old_full:
                issue(gaps, "unversioned_origin", identity)
        for number, event in enumerate(chain, 1):
            record = event["payload"]
            current = record["current"]
            validate_state(state, identity)
            validate_state(current, identity)
            check(type(record["revision_number"]) is int and record["revision_number"] == number
                  and record["previous_revision_number"] == number - 1
                  and record["previous_event_id"] == previous_event
                  and record["previous_revision"] == previous_revision
                  and record["previous"] == state
                  and record["revision"] == token(identity, number, current),
                  "broken_revision_chain", event["id"])
            check(number == 1 or state is not None, "retired_identity_reused", event["id"])
            if current is None:
                check(event["event_type"] == "graph.edge_learned.v1" and state is not None
                      and record.get("operation") == "prune_edge", "invalid_tombstone", event["id"])
            if current is not None and state is not None:
                check(all(current[k] == state[k] for k in ("source", "target", "relation")),
                      "relationship_identity_changed", event["id"])
                check(set(state["evidence_ids"]) <= set(current["evidence_ids"]),
                      "historical_evidence_removed", event["id"])
            for value in (state, current):
                if value is not None:
                    for node_id in (value["source"], value["target"]):
                        check(node_id in nodes, "missing_endpoint", node_id)
                    for reference in value["evidence_ids"]:
                        if reference not in evidence:
                            issue(gaps, "unresolved_evidence_reference", reference)
            state, previous_revision, previous_event = current, record["revision"], event["id"]
        reconstructed[identity] = {"state": state, "revision_number": len(chain),
                                   "revision": previous_revision, "event_id": previous_event}
        head = heads.get(identity)
        check(head is not None and head["revision_number"] == len(chain)
              and head["revision"] == previous_revision and head["event_id"] == previous_event
              and strict_json(head["state"]) == state, "permanent_head_mismatch", identity)
        check(live.get(identity) == state and (identity in live) == (state is not None),
              "edge_projection_mismatch", identity)

    for identity in sorted(set(heads) - set(chains)):
        issue(errors, "orphan_identity_head", identity)
    for identity in sorted((set(live) | legacy_edges) - set(chains)):
        issue(gaps, "unversioned_relationship", identity)
    for identity in sorted(set(nodes) - set(verified_nodes)):
        issue(gaps, "node_origin_unverified", identity)
    for identity, value in verified_nodes.items():
        check(nodes.get(identity) == value, "node_projection_mismatch", identity)
    for operation in sorted(set(assertions) - used_assertions):
        issue(errors, "orphan_assertion_receipt", operation)
    for identity in sorted(set(rewires) - used_rewires):
        issue(gaps, "legacy_rewire_record", identity)
    for outcome, receipt in receipts.items():
        for record in strict_json(receipt["result"]).get("graph_transitions_v1", []):
            event_id = record["event_id"]
            check(event_id in learned_ids and event_by_id[event_id]["payload"] == record,
                  "orphan_learning_transition", outcome)
    # De-duplicate diagnostics without suppressing any distinct identity/code.
    def unique(items):
        return [dict(code=code, identity=identity) for code, identity in
                sorted({(item["code"], item["identity"]) for item in items})]

    errors, gaps = unique(errors), unique(gaps)
    return {"contract": "brain-independent-graph-reconstruction-v1",
            "status": "inconsistent" if errors else "incomplete" if gaps else "consistent",
            "errors": errors, "historical_gaps": gaps,
            "versioned_relationships": len(reconstructed),
            "active_versioned_relationships": sum(x["state"] is not None for x in reconstructed.values()),
            "retired_relationships": sum(x["state"] is None for x in reconstructed.values()),
            "persisted_relationships": len(live), "persisted_nodes": len(nodes),
            "reconstruction_sha256": fingerprint(reconstructed),
            "external_factual_accuracy_certified": False,
            "external_cryptographic_anchor_verified": False}


def verify_graph(snapshot: Path) -> dict:
    with open_immutable_sqlite(snapshot) as conn:
        return reconstruct(conn)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path)
    args = parser.parse_args()
    result = verify_graph(args.snapshot)
    print(json.dumps(result, sort_keys=True, indent=2))
    if result["status"] != "consistent":
        raise SystemExit(2 if result["status"] == "incomplete" else 1)


if __name__ == "__main__":
    main()
