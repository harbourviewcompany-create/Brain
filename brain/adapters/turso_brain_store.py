from __future__ import annotations

from contextlib import contextmanager
from dataclasses import asdict
from hashlib import sha256
import json
from math import isfinite
import threading
import time
from typing import Any
from uuid import NAMESPACE_URL, UUID, uuid5

from ..beliefs import is_internal_evidence, rebuild_fingerprints
from ..domain import Belief, BeliefState, Edge, Evidence, Node, RewireEvent, RewireOperation
from ..events import BrainEvent
from ..memory import InMemoryBrainStore
from ..projections import default_projection_engine
from ..prediction import Prediction
from .turso import (
    TursoDatabase,
    TursoEventStore,
    TursoProjectionCheckpointStore,
    _dt,
    _iso,
    _json_dumps,
    _json_loads,
    _uuid,
)


class TursoBrainStore(InMemoryBrainStore):
    """Write-through Brain state for stateless/serverless execution.

    The in-memory dictionaries remain disposable runtime projections. Turso is
    authoritative and hydrate() rebuilds them on cold start just as the legacy
    PostgresBrainStore does.
    """

    COGNITION_EVENT_TYPES = (
        "cycle.completed",
        "signal.enqueued",
        "observation.received",
        "belief.created",
        "belief.updated",
    )

    def __init__(
        self,
        database_url: str | None = None,
        auth_token: str | None = None,
        *,
        db: TursoDatabase | None = None,
    ) -> None:
        super().__init__()
        self._owns_db = db is None
        self.db = db or TursoDatabase(database_url, auth_token)
        self.event_store = TursoEventStore(self.db)
        self.checkpoint_store = TursoProjectionCheckpointStore(self.db)
        self._refresh_lock = threading.Lock()
        self.hydrate()
        self._hydrated_at: float | None = time.monotonic()

    def close(self) -> None:
        if self._owns_db:
            self.db.close()

    def database_healthy(self, *, timeout: float = 3.0) -> bool:
        del timeout  # network timeout belongs to the libSQL client transport
        try:
            row = self.db.connection.execute("SELECT 1").fetchone()
            return bool(row and int(row[0]) == 1)
        except Exception:
            return False

    def storage_health(self) -> dict[str, Any]:
        try:
            return self.event_store.health()
        except Exception as exc:
            return {"reachable": False, "error": type(exc).__name__}

    def hydrate(self) -> None:
        self.beliefs.clear()
        self.evidence.clear()
        self.nodes.clear()
        self.edges.clear()
        self.predictions.clear()
        self.rewires.clear()

        for row in self.db.fetchall(
            "SELECT id,statement,confidence,state,unknowns,version,updated_at FROM beliefs"
        ):
            belief = Belief(
                id=UUID(str(row["id"])),
                statement=str(row["statement"]),
                confidence=float(row["confidence"]),
                state=BeliefState(str(row["state"])),
                unknowns=list(_json_loads(row.get("unknowns"), [])),
                updated_at=_dt(row["updated_at"]),
                version=int(row["version"]),
            )
            self.beliefs[belief.id] = belief

        for row in self.db.fetchall(
            "SELECT id,observation_id,claim,reliability,created_at,metadata FROM evidence"
        ):
            metadata = dict(_json_loads(row.get("metadata"), {}))
            source_id = str(metadata.pop("source_id", "unknown"))
            evidence = Evidence(
                id=UUID(str(row["id"])),
                observation_id=_uuid(row.get("observation_id")),
                claim=str(row["claim"]),
                source_id=source_id,
                reliability=float(row["reliability"]),
                created_at=_dt(row["created_at"]),
                metadata=metadata,
            )
            self.evidence[evidence.id] = evidence

        for row in self.db.fetchall("SELECT belief_id,evidence_id,relation FROM belief_evidence"):
            belief = self.beliefs.get(UUID(str(row["belief_id"])))
            if belief is None:
                continue
            evidence_id = UUID(str(row["evidence_id"]))
            if str(row["relation"]) == "supports":
                belief.supporting_evidence.add(evidence_id)
            elif str(row["relation"]) == "contradicts":
                belief.contradicting_evidence.add(evidence_id)

        for belief in self.beliefs.values():
            rebuild_fingerprints(belief, self.evidence)

        for row in self.db.fetchall("SELECT id,kind,node_key,properties FROM graph_nodes"):
            node = Node(
                id=UUID(str(row["id"])),
                kind=str(row["kind"]),
                key=str(row["node_key"]),
                properties=dict(_json_loads(row.get("properties"), {})),
            )
            self.nodes[node.id] = node

        for row in self.db.fetchall(
            "SELECT id,source_id,target_id,relation,weight,confidence,evidence_ids,updated_at "
            "FROM graph_edges"
        ):
            edge = Edge(
                id=UUID(str(row["id"])),
                source=UUID(str(row["source_id"])),
                target=UUID(str(row["target_id"])),
                relation=str(row["relation"]),
                weight=float(row["weight"]),
                confidence=float(row["confidence"]),
                evidence_ids={UUID(str(value)) for value in _json_loads(row.get("evidence_ids"), [])},
                updated_at=_dt(row["updated_at"]),
            )
            self.edges[edge.id] = edge

        for row in self.db.fetchall(
            "SELECT id,operation,target_id,reason,previous,current,evidence_ids,created_at "
            "FROM rewire_events ORDER BY created_at,id"
        ):
            self.rewires.append(
                RewireEvent(
                    id=UUID(str(row["id"])),
                    operation=RewireOperation(str(row["operation"])),
                    target_id=UUID(str(row["target_id"])),
                    reason=str(row["reason"]),
                    previous=dict(_json_loads(row.get("previous"), {})),
                    current=dict(_json_loads(row.get("current"), {})),
                    evidence_ids=[UUID(str(value)) for value in _json_loads(row.get("evidence_ids"), [])],
                    created_at=_dt(row["created_at"]),
                )
            )

    def cognition_counters(self, max_age_seconds: float = 0.0) -> dict[str, int]:
        # Turso reads permanent indexed counts directly; no process-local cache.
        del max_age_seconds
        return self.event_store.count_by_type(self.COGNITION_EVENT_TYPES)

    def refresh_if_stale(self, max_age_seconds: float) -> bool:
        if max_age_seconds < 0:
            return False
        now = time.monotonic()
        with self._refresh_lock:
            if self._hydrated_at is not None and now - self._hydrated_at < max_age_seconds:
                return False
            self._hydrated_at = now
        self.hydrate()
        return True

    def append(self, event) -> None:
        self.event_store.append(event)
        # Keep only process-local new events in the disposable list; canonical
        # replay/read operations always delegate to event_store.
        InMemoryBrainStore.append(self, event)

    def read_all(self, *, limit: int | None = None):
        return self.event_store.read_all(limit=limit)

    def read_recent(self, *, event_types, limit: int = 200):
        return self.event_store.read_recent(event_types=event_types, limit=limit)

    def read_after(self, occurred_at, event_id: UUID):
        return self.event_store.read_after(occurred_at, event_id)

    @contextmanager
    def _unowned_write(self):
        """Serialize direct API state writes against the cognitive owner.

        No ambient token or access to an unrelated worker's reservation.
        Keep projection, event and identity changes in the same transaction.
        """
        with self.db._lock:
            conn = self.db.connection
            conn.execute("BEGIN")
            try:
                rows = conn.execute(
                    """UPDATE brain_cognition_owner SET generation=generation
                       WHERE singleton=1 AND owner IS NULL
                       AND NOT EXISTS (SELECT 1 FROM brain_sensory_inbox
                                       WHERE status IN ('processing','failed'))
                       RETURNING generation"""
                ).fetchall()
                if len(rows) != 1:
                    raise ValueError("direct cognitive write blocked by ownership")
                yield conn
                conn.commit()
            except BaseException:
                conn.rollback()
                raise

    @staticmethod
    def _insert_canonical_event(conn, event: BrainEvent) -> None:
        conn.execute("INSERT INTO brain_event_ids(id,occurred_at) VALUES (?,?)",
                     (str(event.id), _iso(event.occurred_at)))
        conn.execute(
            """INSERT INTO brain_events
               (id,event_type,aggregate_type,aggregate_id,causation_id,correlation_id,payload,occurred_at)
               VALUES (?,?,?,?,?,?,?,?)""", TursoEventStore._event_values(event))
        conn.execute(
            """INSERT INTO brain_event_type_counts(event_type,event_count) VALUES (?,1)
               ON CONFLICT(event_type) DO UPDATE SET event_count=event_count+1""",
            (event.event_type,))

    def _save_projection(self, conn, item) -> None:
        if isinstance(item, Belief):
            conn.execute(
                """
                INSERT INTO beliefs(id,statement,confidence,state,unknowns,version,updated_at)
                VALUES (?,?,?,?,?,?,?)
                ON CONFLICT(id) DO UPDATE SET statement=excluded.statement,
                    confidence=excluded.confidence,state=excluded.state,
                    unknowns=excluded.unknowns,version=excluded.version,
                    updated_at=excluded.updated_at
                """,
                (
                    str(item.id),
                    item.statement,
                    item.confidence,
                    str(item.state),
                    _json_dumps(list(item.unknowns)),
                    item.version,
                    _iso(item.updated_at),
                ),
            )
            for evidence_id in item.supporting_evidence:
                conn.execute(
                    """
                    INSERT INTO belief_evidence(belief_id,evidence_id,relation) VALUES (?,?,'supports')
                    ON CONFLICT(belief_id,evidence_id) DO UPDATE SET relation='supports'
                    """,
                    (str(item.id), str(evidence_id)),
                )
            for evidence_id in item.contradicting_evidence:
                conn.execute(
                    """
                    INSERT INTO belief_evidence(belief_id,evidence_id,relation) VALUES (?,?,'contradicts')
                    ON CONFLICT(belief_id,evidence_id) DO UPDATE SET relation='contradicts'
                    """,
                    (str(item.id), str(evidence_id)),
                )
        elif isinstance(item, Evidence):
            metadata = dict(item.metadata)
            metadata["source_id"] = item.source_id
            conn.execute(
                """
                INSERT INTO evidence(id,observation_id,claim,reliability,stance,created_at,metadata)
                VALUES (?,?,?,?,'neutral',?,?)
                ON CONFLICT(id) DO UPDATE SET claim=excluded.claim,
                    reliability=excluded.reliability,metadata=excluded.metadata
                """,
                (
                    str(item.id),
                    str(item.observation_id) if item.observation_id else None,
                    item.claim,
                    item.reliability,
                    _iso(item.created_at),
                    _json_dumps(metadata),
                ),
            )
        else:
            raise TypeError(type(item))

    def save(self, item) -> None:
        # Compatibility path for callers outside BrainRuntime. These standalone
        # projections are not a certified cognitive transition.
        if isinstance(item, (Belief, Evidence)):
            with self._unowned_write() as conn:
                self._save_projection(conn, item)
            InMemoryBrainStore.save(self, item)
            return
        if isinstance(item, Prediction):
            raise ValueError("prediction persistence requires audited prediction store")
        InMemoryBrainStore.save(self, item)

    def create_belief_with_event(self, belief: Belief) -> Belief:
        event = BrainEvent("belief.created", "belief", belief.id, asdict(belief),
                           occurred_at=belief.updated_at)
        with self._unowned_write() as conn:
            if self.db.fetchone("SELECT id FROM beliefs WHERE id=?", (str(belief.id),)):
                raise ValueError("belief identity already exists")
            if any(e.aggregate_id == belief.id and e.aggregate_type == "belief"
                   for e in self.event_store.read_all()):
                raise ValueError("belief identity already exists in canonical history")
            self._save_projection(conn, belief)
            self._insert_canonical_event(conn, event)
        InMemoryBrainStore.save(self, belief)
        InMemoryBrainStore.append(self, event)
        return belief

    def _current_belief(self, belief_id: UUID) -> Belief:
        row = self.db.fetchone("SELECT * FROM beliefs WHERE id=?", (str(belief_id),))
        if row is None:
            raise ValueError("belief missing from durable projection")
        belief = Belief(id=belief_id, statement=row["statement"], confidence=float(row["confidence"]),
                        state=BeliefState(row["state"]), unknowns=list(_json_loads(row["unknowns"], [])),
                        version=int(row["version"]), updated_at=_dt(row["updated_at"]))
        records = {}
        for link in self.db.fetchall(
            """SELECT l.evidence_id,l.relation,e.id,e.observation_id,e.claim,e.reliability,e.created_at,e.metadata
               FROM belief_evidence l LEFT JOIN evidence e ON e.id=l.evidence_id WHERE l.belief_id=?""",
            (str(belief_id),),
        ):
            if link["id"] is None or link["relation"] not in ("supports", "contradicts"):
                raise ValueError("belief evidence linkage requires reconciliation")
            evidence_id = UUID(link["id"])
            metadata = dict(_json_loads(link["metadata"], {}))
            source = metadata.pop("source_id", None)
            if not isinstance(source, str) or not source:
                raise ValueError("belief evidence provenance requires reconciliation")
            records[evidence_id] = Evidence(
                id=evidence_id, observation_id=_uuid(link["observation_id"]),
                claim=link["claim"], reliability=float(link["reliability"]),
                created_at=_dt(link["created_at"]), source_id=source, metadata=metadata,
            )
            target = belief.supporting_evidence if link["relation"] == "supports" else belief.contradicting_evidence
            target.add(evidence_id)
        return rebuild_fingerprints(belief, records)

    def learn_with_event(self, belief: Belief, evidence: Evidence, supports: bool,
                         *, engine, contradictions) -> Belief:
        with self._unowned_write() as conn:
            current = self._current_belief(belief.id)
            if current.version != belief.version:
                raise ValueError("stale belief version; refresh before learning")
            prior = default_projection_engine().replay(self.event_store.read_all())["beliefs"].get(belief.id)
            if (prior is None or prior.get("statement") != current.statement
                    or prior.get("confidence") != current.confidence
                    or prior.get("state") != str(current.state)
                    or prior.get("version", 1) != current.version
                    or {str(x) for x in prior.get("supporting_evidence", [])} != {str(x) for x in current.supporting_evidence}
                    or {str(x) for x in prior.get("contradicting_evidence", [])} != {str(x) for x in current.contradicting_evidence}):
                raise ValueError("belief projection diverges from canonical history")
            if self.db.fetchone("SELECT id FROM evidence WHERE id=?", (str(evidence.id),)):
                raise ValueError("evidence identity already exists; reconciliation required")
            internal = is_internal_evidence(evidence)
            contradiction = None if internal else contradictions.inspect(current, evidence, supports)
            updated = engine.apply_evidence(current, evidence, supports)
            self._save_projection(conn, evidence)
            if not internal:
                conn.execute("UPDATE evidence SET stance=? WHERE id=?",
                             ("supports" if supports else "contradicts", str(evidence.id)))
            self._save_projection(conn, updated)
            events = [
                BrainEvent("evidence.created", "evidence", evidence.id, {
                    "claim": evidence.claim, "source_id": evidence.source_id,
                    "reliability": evidence.reliability,
                    "observation_id": str(evidence.observation_id) if evidence.observation_id else None,
                    "supports": supports, "evidence_origin_id": evidence.metadata.get("evidence_origin_id"),
                    "epistemic_kind": "internal_hypothesis" if internal else "observation_candidate",
                    "independent_evidence_eligible": not internal,
                }),
                BrainEvent("belief.updated", "belief", updated.id, {
                    "statement": updated.statement, "confidence": updated.confidence,
                    "state": str(updated.state), "version": updated.version,
                    "supports": supports, "evidence_id": str(evidence.id),
                    "independent_evidence_eligible": not internal,
                    "evidence_fingerprints": sorted(updated.evidence_fingerprints),
                }),
            ]
            if contradiction is not None:
                events.append(BrainEvent("contradiction.detected", "belief", updated.id, {
                    "evidence_id": str(evidence.id), "severity": contradiction.severity,
                    "question": contradiction.question,
                }))
            for event in events:
                self._insert_canonical_event(conn, event)
        InMemoryBrainStore.save(self, evidence)
        InMemoryBrainStore.save(self, updated)
        for event in events:
            InMemoryBrainStore.append(self, event)
        return updated

    @staticmethod
    def _graph_state(row) -> dict:
        links = json.loads(row["evidence_ids"])
        if not isinstance(links, list) or len(set(links)) != len(links):
            raise ValueError("graph evidence links require reconciliation")
        return {"id": str(UUID(row["id"])), "source": str(UUID(row["source_id"])),
                "target": str(UUID(row["target_id"])), "relation": row["relation"],
                "weight": float(row["weight"]), "confidence": float(row["confidence"]),
                "evidence_ids": sorted(str(UUID(x)) for x in links),
                "updated_at": _iso(_dt(row["updated_at"]))}

    @staticmethod
    def _graph_digest(value) -> str:
        return sha256(json.dumps(value, sort_keys=True, separators=(",", ":"),
                                 allow_nan=False).encode()).hexdigest()

    @staticmethod
    def _write_graph_edge(conn, edge: Edge, evidence_ids: list[str]) -> None:
        """Shared, transaction-scoped write; caller owns authorization and audit."""
        if (not edge.relation.strip()
                or not all(isfinite(v) and 0 <= v <= 1 for v in (edge.weight, edge.confidence))):
            raise ValueError("invalid graph edge state")
        rows = conn.execute(
            """INSERT INTO graph_edges(id,source_id,target_id,relation,weight,confidence,evidence_ids,updated_at)
               VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
               weight=excluded.weight,confidence=excluded.confidence,
               evidence_ids=excluded.evidence_ids,updated_at=excluded.updated_at
               WHERE graph_edges.source_id=excluded.source_id AND graph_edges.target_id=excluded.target_id
                 AND graph_edges.relation=excluded.relation RETURNING id""",
            (str(edge.id), str(edge.source), str(edge.target), edge.relation, edge.weight,
             edge.confidence, _json_dumps(sorted(set(evidence_ids))), _iso(edge.updated_at)),
        ).fetchall()
        if len(rows) != 1:
            raise ValueError("graph relationship identity cannot be reassigned")

    @staticmethod
    def _write_rewire_record(conn, event: RewireEvent) -> None:
        conn.execute(
            """INSERT INTO rewire_events
               (id,operation,target_id,reason,previous,current,evidence_ids,created_at)
               VALUES (?,?,?,?,?,?,?,?)""",
            (str(event.id), str(event.operation), str(event.target_id), event.reason,
             _json_dumps(event.previous), _json_dumps(event.current),
             _json_dumps([str(x) for x in event.evidence_ids]), _iso(event.created_at)),
        )

    def graph_edge_revision(self, edge_id: UUID) -> dict | None:
        row = self.db.fetchone("SELECT * FROM graph_edges WHERE id=?", (str(edge_id),))
        if row is None:
            return None
        state = self._graph_state(row)
        return {"current": state, "revision": self._graph_digest(state),
                "knowledge_status": "not_independently_verified"}

    def assert_graph_edge(self, edge: Edge, *, operation_id: UUID,
                          expected_revision: str | None = None,
                          reason: str = "Operator graph assertion",
                          _actor_scope: str = "authenticated_api") -> dict:
        """One authorized mutation, with full prior/current state and receipt.

        An authenticated API assertion is not independently adjudicated truth.
        Existing legacy graph rows are retained as observed prior state, not
        represented as historically verified. Exact retries return the
        committed receipt, never overwrite the current projection.
        """
        if (not edge.relation.strip() or not reason.strip()
                or not all(isfinite(v) and 0 <= v <= 1 for v in (edge.weight, edge.confidence))):
            raise ValueError("invalid graph assertion")
        requested = sorted(str(x) for x in edge.evidence_ids)
        request = {"contract": "brain-graph-assertion-v1", "operation_id": str(operation_id),
                   "id": str(edge.id), "source": str(edge.source), "target": str(edge.target),
                   "relation": edge.relation, "weight": float(edge.weight),
                   "confidence": float(edge.confidence), "evidence_ids": requested,
                   "expected_revision": expected_revision, "reason": reason}
        if _actor_scope not in ("authenticated_api", "legacy_adapter"):
            raise ValueError("invalid graph actor scope")
        if _actor_scope != "authenticated_api":
            request["actor_scope"] = _actor_scope
        fingerprint = self._graph_digest(request)
        event_id = uuid5(NAMESPACE_URL, f"brain:graph:assertion:v1:{operation_id}")
        with self._unowned_write() as conn:
            receipt = self.db.fetchone(
                "SELECT request_sha256,event_id,result FROM brain_graph_operations WHERE operation_id=?",
                (str(operation_id),),
            )
            if receipt is not None:
                if receipt["request_sha256"] != fingerprint:
                    raise ValueError("graph operation identity conflicts with committed receipt")
                result = json.loads(receipt["result"])
                matches = [e for e in self.event_store.read_all() if e.id == event_id]
                identity = self.db.fetchone("SELECT occurred_at FROM brain_event_ids WHERE id=?", (str(event_id),))
                if (receipt["event_id"] != str(event_id) or len(matches) != 1 or identity is None
                        or matches[0].event_type != "graph.edge_asserted.v1"
                        or matches[0].aggregate_type != "edge" or matches[0].aggregate_id != edge.id
                        or matches[0].correlation_id != operation_id
                        or _iso(_dt(identity["occurred_at"])) != _iso(matches[0].occurred_at)
                        or matches[0].payload != result or result.get("request_sha256") != fingerprint):
                    raise ValueError("graph operation receipt requires reconciliation")
                return result

            row = self.db.fetchone("SELECT * FROM graph_edges WHERE id=?", (str(edge.id),))
            previous = self._graph_state(row) if row is not None else None
            prior_revision = self._graph_digest(previous) if previous is not None else None
            if expected_revision != prior_revision:
                raise ValueError("stale graph revision; obtain current state before mutation")
            if previous is not None and (previous["source"], previous["target"], previous["relation"]) != (
                    str(edge.source), str(edge.target), edge.relation):
                raise ValueError("graph relationship identity cannot be reassigned")
            evidence_ids = sorted(set(requested) | set(previous["evidence_ids"] if previous else []))
            for key in evidence_ids:
                if self.db.fetchone("SELECT id FROM evidence WHERE id=?", (key,)) is None:
                    raise ValueError("graph evidence reference requires reconciliation")

            nodes = []
            for node_id in sorted({str(edge.source), str(edge.target)}):
                inserted = conn.execute(
                    """INSERT INTO graph_nodes(id,kind,node_key,properties) VALUES (?,'entity',?,'{}')
                       ON CONFLICT(id) DO NOTHING RETURNING id""", (node_id, node_id),
                ).fetchall()
                node = self.db.fetchone("SELECT * FROM graph_nodes WHERE id=?", (node_id,))
                if node is None:
                    raise ValueError("graph node persistence failed")
                nodes.append({"id": node_id, "kind": node["kind"], "key": node["node_key"],
                              "properties": json.loads(node["properties"]), "created": bool(inserted)})
            self._write_graph_edge(conn, edge, evidence_ids)
            current = self._graph_state(self.db.fetchone("SELECT * FROM graph_edges WHERE id=?", (str(edge.id),)))
            result = {"contract": request["contract"], "operation_id": str(operation_id),
                      "event_id": str(event_id), "request_sha256": fingerprint,
                      "actor_scope": _actor_scope, "knowledge_status": "operator_assertion_unverified",
                      "reason": reason, "previous": previous, "previous_revision": prior_revision,
                      "current": current, "revision": self._graph_digest(current), "nodes": nodes,
                      "historical_provenance": "observed_prior_state_not_certified" if previous else "new_assertion"}
            event = BrainEvent("graph.edge_asserted.v1", "edge", edge.id, result,
                               id=event_id, correlation_id=operation_id)
            self._insert_canonical_event(conn, event)
            conn.execute(
                """INSERT INTO brain_graph_operations(operation_id,request_sha256,event_id,result,committed_at)
                   VALUES (?,?,?,?,?)""",
                (str(operation_id), fingerprint, str(event_id), _json_dumps(result), _iso(event.occurred_at)),
            )
        # All caches are disposable; force a fresh read rather than publishing
        # stale receipt state over a newer concurrent commit.
        self._hydrated_at = None
        return result

    def upsert_node(self, node: Node) -> None:
        with self._unowned_write() as conn:
            before = self.db.fetchone("SELECT * FROM graph_nodes WHERE id=?", (str(node.id),))
            current = {"id": str(node.id), "kind": node.kind, "key": node.key, "properties": node.properties}
            if before is not None:
                if current != {"id": before["id"], "kind": before["kind"], "key": before["node_key"],
                               "properties": json.loads(before["properties"])}:
                    raise ValueError("legacy node modification requires audited graph operation")
            else:
                conn.execute("INSERT INTO graph_nodes(id,kind,node_key,properties) VALUES (?,?,?,?)",
                             (str(node.id), node.kind, node.key, _json_dumps(node.properties)))
                self._insert_canonical_event(conn, BrainEvent("graph.node_asserted.v1", "node", node.id,
                    {"current": current, "actor_scope": "legacy_adapter",
                     "knowledge_status": "unverified_assertion"}))
        self._hydrated_at = None

    def upsert_edge(self, edge: Edge) -> None:
        # Legacy creation is idempotent, but changing a committed edge requires
        # an explicit revision and operation ID via the assertion contract.
        self.assert_graph_edge(edge, operation_id=uuid5(NAMESPACE_URL, f"brain:legacy-edge:v1:{edge.id}"),
                               reason="Legacy adapter graph assertion", _actor_scope="legacy_adapter")

    def log_rewire(self, event: RewireEvent) -> None:
        # A detached rewire record must not claim that a mutation occurred.
        # Exact existing records may be acknowledged, never inserted here.
        with self._unowned_write():
            row = self.db.fetchone("SELECT * FROM rewire_events WHERE id=?", (str(event.id),))
            expected = (str(event.operation), str(event.target_id), event.reason,
                        _json_dumps(event.previous), _json_dumps(event.current),
                        _json_dumps([str(x) for x in event.evidence_ids]), _iso(event.created_at))
            if row is None or tuple(row[key] for key in (
                    "operation", "target_id", "reason", "previous", "current", "evidence_ids", "created_at"
            )) != expected:
                raise ValueError("rewire requires an audited graph transaction")
        self._hydrated_at = None
