from __future__ import annotations

from copy import deepcopy
from dataclasses import asdict
from datetime import timedelta
from hashlib import sha256
from math import isfinite
from uuid import NAMESPACE_URL, UUID, uuid5

from ..attribution import AttributionRecord, LearningResult
from ..domain import Edge, Outcome, RewireEvent, RewireOperation, utcnow
from ..events import BrainEvent
from ..prediction import Prediction, PredictionResolution, PredictionStatus
from .turso import TursoDatabase, TursoEventStore, _dt, _iso, _json_dumps, _json_loads, _uuid


class TursoPredictionStore:
    def __init__(self, db: TursoDatabase) -> None:
        self.db = db

    @staticmethod
    def _values(prediction: Prediction):
        return (
                str(prediction.id),
                prediction.statement,
                prediction.expected_value,
                prediction.confidence,
                int(prediction.horizon.total_seconds()),
                str(prediction.belief_id) if prediction.belief_id else None,
                str(prediction.action_id) if prediction.action_id else None,
                _json_dumps(list(prediction.edge_ids)),
                _json_dumps(list(prediction.source_keys)),
                str(prediction.status),
                _iso(prediction.created_at),
                _iso(prediction.resolve_by) if prediction.resolve_by else None,
                _iso(prediction.resolved_at) if prediction.resolved_at else None,
                _json_dumps(dict(prediction.metadata)),
            )

    @staticmethod
    def _guard_prediction_writer(conn, reservation: tuple[str, int] | None = None) -> None:
        """Serialize permission with owner acquisition inside the write transaction."""
        if reservation is None:
            rows = conn.execute(
                """UPDATE brain_cognition_owner SET generation=generation
                   WHERE singleton=1 AND owner IS NULL
                   AND NOT EXISTS (SELECT 1 FROM brain_sensory_inbox
                                   WHERE status IN ('processing','failed'))
                   RETURNING generation"""
            ).fetchall()
        else:
            rows = conn.execute(
                """UPDATE brain_cognition_owner SET generation=generation
                   WHERE singleton=1 AND owner=? AND generation=?
                   AND NOT EXISTS (SELECT 1 FROM brain_sensory_inbox
                                   WHERE status IN ('processing','failed'))
                   RETURNING generation""", reservation,
            ).fetchall()
        if len(rows) != 1:
            raise ValueError("prediction write blocked by cognitive ownership")

    def save(self, prediction: Prediction) -> None:
        """Legacy entry point permits only an exact no-op, never an unaudited mutation."""
        with self.db._lock:
            conn = self.db.connection
            conn.execute("BEGIN")
            try:
                self._guard_prediction_writer(conn)
                row = conn.execute(
                    """SELECT id,statement,expected_value,confidence,horizon_seconds,belief_id,action_id,
                       edge_ids,source_keys,status,created_at,resolve_by,resolved_at,metadata
                       FROM predictions WHERE id=?""", (str(prediction.id),),
                ).fetchone()
                if row is None or tuple(row) != self._values(prediction):
                    raise ValueError("prediction mutation requires an audited lifecycle operation")
                conn.commit()
            except BaseException:
                conn.rollback()
                raise

    def record_outcome_atomic(self, service, outcome: Outcome, **kwargs) -> LearningResult:
        """Commit one outcome, projections, audit events and receipt together.

        Only the existing Turso composition is supported; never fall back to
        split transactions when a mixed persistence topology is supplied.
        """
        if not isinstance(service.event_store, TursoEventStore) or service.event_store.db is not self.db:
            raise ValueError("learning ledger must share a database")
        for store, expected in ((service.edges, TursoEdgeStore),
                                (service.attributions, TursoAttributionStore),
                                (service.sources, TursoSourceStore)):
            if store is not None and (not isinstance(store, expected) or store.db is not self.db):
                raise ValueError("learning stores must share a database")
        request = asdict(outcome)
        # The submission timestamp is server-assigned, not retry identity.
        request.pop("created_at")
        fingerprint = sha256(_json_dumps({"version": 1, "outcome": request, "options": kwargs}).encode()).hexdigest()
        with self.db._lock:
            conn = self.db.connection
            conn.execute("BEGIN")
            try:
                # Acquire the database writer boundary before reading any state.
                # Do not borrow a concurrent heartbeat's owner token.
                gate = conn.execute(
                    """UPDATE brain_cognition_owner SET generation=generation
                       WHERE singleton=1 AND owner IS NULL
                       AND NOT EXISTS (SELECT 1 FROM brain_sensory_inbox
                                       WHERE status IN ('processing','failed'))
                       RETURNING generation"""
                ).fetchall()
                if not gate:
                    raise ValueError("learning blocked by unresolved cognitive ownership")
                receipt = self.db.fetchone(
                    "SELECT outcome_id,request_sha256,result,event_ids FROM brain_learning_receipts WHERE outcome_id=?",
                    (str(outcome.id),),
                )
                if receipt is not None:
                    if receipt["request_sha256"] != fingerprint:
                        raise ValueError("learning outcome identity conflicts with committed receipt")
                    result, _ = _verify_learning_evidence(
                        receipt, {str(e.id): e for e in service.event_store.read_all()},
                    )
                    conn.commit()
                    return result
                # Legacy outcomes lack a receipt. Do not infer a safe retry.
                history = service.event_store.read_all()
                if (self.db.fetchone("SELECT id FROM attribution_records WHERE outcome_id=?", (str(outcome.id),))
                        or any(e.event_type == "outcome.recorded" and e.aggregate_id == outcome.id
                               for e in history)):
                    raise ValueError("historical outcome requires reconciliation")
                # Work on a private engine so a failed write cannot advance
                # the caller's process-local adaptation history.
                engine = deepcopy(service.attribution_engine)
                sequence, config = self._restore_adaptation(engine, history)
                rate = engine.effective_edge_learn_rate
                result = service._compute_outcome(outcome, engine=engine, **kwargs)
                if result.resolution is not None:
                    prediction = result.resolution.prediction
                    changed = conn.execute(
                        """UPDATE predictions SET status='resolved',resolved_at=?
                           WHERE id=? AND status='open' RETURNING id""",
                        (_iso(prediction.resolved_at), str(prediction.id)),
                    ).fetchall()
                    if len(changed) != 1:
                        raise ValueError("prediction resolution conflicts with current state")
                if service.edges is not None:
                    for edge in result.updated_edges:
                        service.edges._upsert_edge(conn, edge)
                    for edge_id in result.pruned_edge_ids:
                        service.edges._delete_edge(conn, edge_id)
                if service.attributions is not None:
                    service.attributions._save_attribution(conn, result)
                if service.sources is not None:
                    for key, delta in result.attribution.source_deltas.items():
                        service.sources._apply_utility_delta(conn, key, delta)
                event_ids = []
                def emit(event):
                    self._insert_event(conn, event)
                    event_ids.append(str(event.id))
                service._emit_learning_events(outcome, result, append=emit)
                conn.execute(
                    """INSERT INTO brain_learning_receipts(outcome_id,request_sha256,result,event_ids,committed_at)
                       VALUES (?,?,?,?,?)""",
                    (str(outcome.id), fingerprint, _encode_learning_result(result),
                     _json_dumps(event_ids), _iso(utcnow())),
                )
                error = None if result.resolution is None else abs(result.resolution.signed_error)
                if error is not None and not isfinite(error):
                    raise ValueError("nonfinite prediction error")
                conn.execute(
                    """INSERT INTO brain_learning_adaptation
                       (sequence,outcome_id,configuration,prediction_error,effective_rate)
                       VALUES (?,?,?,?,?)""",
                    (sequence, str(outcome.id), config, error, rate),
                )
                conn.commit()
                # The cache is disposable. The next transaction reconstructs
                # its window from the committed sequence, never from this cache.
                service.attribution_engine._recent_errors = engine._recent_errors
                return result
            except BaseException:
                conn.rollback()
                raise

    def _restore_adaptation(self, engine, history: list[BrainEvent]) -> tuple[int, str]:
        """Reconstruct the window in database commit order under the writer gate.

        Do not infer historical ordering from wall clocks or initialize a
        missing historical window as empty. Old receipts without adaptation
        evidence require explicit reconciliation before another outcome.
        """
        window = engine._recent_errors.maxlen
        rates = (engine.base_edge_learn_rate, engine.min_learn_rate, engine.max_learn_rate)
        if (window is None or window <= 0 or not all(isfinite(v) for v in rates)
                or not 0 <= rates[1] <= rates[0] <= rates[2]):
            raise ValueError("invalid adaptation configuration")
        config = _json_dumps({"algorithm": "outcome-volatility-v1", "window": window,
                              "base": rates[0], "min": rates[1], "max": rates[2]})
        rows = self.db.fetchall(
            """SELECT a.sequence,a.outcome_id,a.configuration,a.prediction_error,a.effective_rate,
                      r.outcome_id AS receipt_id
               FROM brain_learning_adaptation a
               LEFT JOIN brain_learning_receipts r ON r.outcome_id=a.outcome_id
               ORDER BY a.sequence"""
        )
        receipts = self.db.fetchall("SELECT outcome_id,event_ids,result FROM brain_learning_receipts")
        receipt_ids = {str(row["outcome_id"]) for row in receipts}
        if (len(rows) != len(receipts)
                or any(row["receipt_id"] is None for row in rows)):
            raise ValueError("adaptation history requires reconciliation: missing journal or receipt")
        # Legacy prediction errors cannot be silently discarded. A receipt's
        # event IDs must account for every observed prediction resolution.
        # Independent receipt/content equivalence remains a separate gate.
        recorded_events = set()
        errors = {}
        by_id = {str(event.id): event for event in history}
        for receipt in receipts:
            _, error = _verify_learning_evidence(receipt, by_id)
            event_ids = _json_loads(receipt["event_ids"], None)
            if recorded_events.intersection(event_ids):
                raise ValueError("learning evidence claimed by multiple receipts")
            recorded_events.update(event_ids)
            errors[str(receipt["outcome_id"])] = error
        for event in history:
            if event.event_type == "prediction.resolved":
                if (str(event.id) not in recorded_events
                        or str(event.payload.get("outcome_id")) not in receipt_ids):
                    raise ValueError("adaptation history requires reconciliation: historical resolution")
        if self.db.fetchone(
            """SELECT a.id FROM attribution_records a
               LEFT JOIN brain_learning_receipts r ON r.outcome_id=a.outcome_id
               WHERE a.prediction_id IS NOT NULL AND r.outcome_id IS NULL LIMIT 1"""
        ):
            raise ValueError("adaptation history requires reconciliation: historical attribution")
        engine._recent_errors.clear()
        for sequence, row in enumerate(rows, 1):
            if int(row["sequence"]) != sequence or row["configuration"] != config:
                raise ValueError("adaptation sequence or configuration requires reconciliation")
            rate = float(row["effective_rate"])
            if not isfinite(rate) or abs(rate - engine.effective_edge_learn_rate) > 1e-12:
                raise ValueError("adaptation history rate mismatch")
            error = row["prediction_error"]
            if error != errors[str(row["outcome_id"])]:
                raise ValueError("adaptation error disagrees with canonical learning evidence")
            if error is not None:
                error = float(error)
                if not isfinite(error) or error < 0:
                    raise ValueError("invalid historical prediction error")
                engine._recent_errors.append(error)
        return len(rows) + 1, config

    def create_with_event(self, prediction: Prediction, event_store, payload: dict,
                          *, reservation: tuple[str, int] | None = None) -> None:
        """Atomic creation; never overwrite an existing prediction.

        Identical open creations can be acknowledged after a lost response.
        Historical or terminal rows cannot be reopened. Outcome atomicity
        and global writer fencing are outside this narrow contract.
        """
        if not isinstance(event_store, TursoEventStore) or event_store.db is not self.db:
            raise ValueError("prediction and ledger must share a database")
        if prediction.status is not PredictionStatus.OPEN:
            raise ValueError("new prediction must be open")
        event = BrainEvent("prediction.created", "prediction", prediction.id, payload,
                           id=uuid5(NAMESPACE_URL, f"brain:prediction:create:v1:{prediction.id}"))
        values = self._values(prediction)
        with self.db._lock:
            conn = self.db.connection
            conn.execute("BEGIN")
            try:
                self._guard_prediction_writer(conn, reservation)
                inserted = conn.execute(
                    """INSERT INTO predictions(
                       id,statement,expected_value,confidence,horizon_seconds,belief_id,action_id,
                       edge_ids,source_keys,status,created_at,resolve_by,resolved_at,metadata
                       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                       ON CONFLICT(id) DO NOTHING RETURNING id""", values).fetchall()
                if not inserted:
                    row = conn.execute(
                        """SELECT id,statement,expected_value,confidence,horizon_seconds,belief_id,action_id,
                           edge_ids,source_keys,status,created_at,resolve_by,resolved_at,metadata
                           FROM predictions WHERE id=?""", (str(prediction.id),)).fetchone()
                    matches = [
                        item for item in event_store._snapshot_events(
                            "SELECT * FROM brain_events WHERE id=?", (str(event.id),),
                        ) if item.id == event.id
                    ]
                    identity = conn.execute(
                        "SELECT occurred_at FROM brain_event_ids WHERE id=?", (str(event.id),),
                    ).fetchone()
                    if (row is None or tuple(row) != values or len(matches) != 1 or identity is None
                            or _iso(_dt(identity[0])) != _iso(matches[0].occurred_at)
                            or matches[0].event_type != event.event_type
                            or matches[0].aggregate_type != event.aggregate_type
                            or matches[0].aggregate_id != event.aggregate_id
                            or matches[0].causation_id is not None or matches[0].correlation_id is not None
                            or _json_dumps(matches[0].payload) != _json_dumps(payload)):
                        raise ValueError("prediction creation conflicts with existing record")
                    conn.commit()
                    return
                self._insert_event(conn, event)
                conn.commit()
            except BaseException:
                conn.rollback()
                raise

    @staticmethod
    def _insert_event(conn, event: BrainEvent) -> None:
        conn.execute("INSERT INTO brain_event_ids(id,occurred_at) VALUES (?,?)",
                     (str(event.id), _iso(event.occurred_at)))
        conn.execute(
            """INSERT INTO brain_events(
               id,event_type,aggregate_type,aggregate_id,causation_id,correlation_id,payload,occurred_at
               ) VALUES (?,?,?,?,?,?,?,?)""", TursoEventStore._event_values(event))
        conn.execute(
            """INSERT INTO brain_event_type_counts(event_type,event_count) VALUES (?,1)
               ON CONFLICT(event_type) DO UPDATE SET event_count=event_count+1""", (event.event_type,))

    def expire_with_event(self, before: Prediction, after: Prediction, event_store, payload: dict) -> bool:
        """Compare-and-set the open record and commit its expiration audit atomically."""
        if not isinstance(event_store, TursoEventStore) or event_store.db is not self.db:
            raise ValueError("prediction and ledger must share a database")
        if (before.status is not PredictionStatus.OPEN or after.status is not PredictionStatus.EXPIRED
                or after.id != before.id or after.resolved_at is None or before.resolve_by is None
                or after.resolved_at < before.resolve_by):
            raise ValueError("invalid prediction expiration transition")
        # Only status and resolved_at may change in an expiration.
        old_values, new_values = self._values(before), self._values(after)
        if any(old_values[i] != new_values[i] for i in range(len(old_values)) if i not in (9, 12)):
            raise ValueError("prediction expiration changes immutable fields")
        event = BrainEvent("prediction.expired", "prediction", after.id, payload,
                           id=uuid5(NAMESPACE_URL, f"brain:prediction:expire:v1:{after.id}"),
                           occurred_at=after.resolved_at)
        with self.db._lock:
            conn = self.db.connection
            conn.execute("BEGIN")
            try:
                self._guard_prediction_writer(conn)
                changed = conn.execute(
                    """UPDATE predictions SET status='expired',resolved_at=?
                       WHERE id IS ? AND statement IS ? AND expected_value IS ? AND confidence IS ?
                       AND horizon_seconds IS ? AND belief_id IS ? AND action_id IS ?
                       AND edge_ids IS ? AND source_keys IS ? AND status IS ?
                       AND created_at IS ? AND resolve_by IS ? AND resolved_at IS ? AND metadata IS ?
                       RETURNING id""",
                    (_iso(after.resolved_at), *old_values),
                ).fetchall()
                if not changed:
                    conn.commit()
                    return False
                self._insert_event(conn, event)
                conn.commit()
                return True
            except BaseException:
                conn.rollback()
                raise

    @staticmethod
    def _row_to_prediction(row) -> Prediction:
        return Prediction(
            id=UUID(str(row["id"])),
            statement=str(row["statement"]),
            expected_value=float(row["expected_value"]),
            confidence=float(row["confidence"]),
            horizon=timedelta(seconds=int(row["horizon_seconds"])),
            belief_id=_uuid(row.get("belief_id")),
            action_id=_uuid(row.get("action_id")),
            edge_ids=[UUID(str(value)) for value in _json_loads(row.get("edge_ids"), [])],
            source_keys=list(_json_loads(row.get("source_keys"), [])),
            status=PredictionStatus(str(row["status"])),
            created_at=_dt(row["created_at"]),
            resolve_by=_dt(row["resolve_by"]) if row.get("resolve_by") else None,
            resolved_at=_dt(row["resolved_at"]) if row.get("resolved_at") else None,
            metadata=dict(_json_loads(row.get("metadata"), {})),
        )

    def get(self, prediction_id: UUID) -> Prediction | None:
        row = self.db.fetchone(
            "SELECT * FROM predictions WHERE id=?",
            (str(prediction_id),),
        )
        return self._row_to_prediction(row) if row else None

    def list_open(self) -> list[Prediction]:
        rows = self.db.fetchall("SELECT * FROM predictions WHERE status='open'")
        return [self._row_to_prediction(row) for row in rows]


class TursoEdgeStore:
    def __init__(self, db: TursoDatabase) -> None:
        self.db = db

    @staticmethod
    def _row_to_edge(row) -> Edge:
        return Edge(
            id=UUID(str(row["id"])),
            source=UUID(str(row["source_id"])),
            target=UUID(str(row["target_id"])),
            relation=str(row["relation"]),
            weight=float(row["weight"]),
            confidence=float(row["confidence"]),
            evidence_ids={UUID(str(value)) for value in _json_loads(row.get("evidence_ids"), [])},
            updated_at=_dt(row["updated_at"]),
        )

    def get_edge(self, edge_id: UUID) -> Edge | None:
        row = self.db.fetchone("SELECT * FROM graph_edges WHERE id=?", (str(edge_id),))
        return self._row_to_edge(row) if row else None

    def list_edges(self) -> list[Edge]:
        rows = self.db.fetchall("SELECT * FROM graph_edges ORDER BY updated_at DESC,id")
        return [self._row_to_edge(row) for row in rows]

    def upsert_edge(self, edge: Edge) -> None:
        with self.db._lock:
            conn = self.db.connection
            conn.execute("BEGIN")
            try:
                self._upsert_edge(conn, edge)
                conn.commit()
            except BaseException:
                conn.rollback()
                raise

    def _upsert_edge(self, conn, edge: Edge) -> None:
        updated_at = edge.updated_at or utcnow()
        conn.execute(
            """
            INSERT INTO graph_edges(id,source_id,target_id,relation,weight,confidence,evidence_ids,updated_at)
            VALUES (?,?,?,?,?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET weight=excluded.weight,
                confidence=excluded.confidence,evidence_ids=excluded.evidence_ids,
                updated_at=excluded.updated_at
            """,
            (
                str(edge.id),
                str(edge.source),
                str(edge.target),
                edge.relation,
                edge.weight,
                edge.confidence,
                _json_dumps(list(edge.evidence_ids)),
                _iso(updated_at),
            ),
        )

    def delete_edge(self, edge_id: UUID) -> None:
        with self.db._lock:
            conn = self.db.connection
            conn.execute("BEGIN")
            try:
                self._delete_edge(conn, edge_id)
                conn.commit()
            except BaseException:
                conn.rollback()
                raise

    def _delete_edge(self, conn, edge_id: UUID) -> None:
        conn.execute("DELETE FROM graph_edges WHERE id=?", (str(edge_id),))


class TursoAttributionStore:
    def __init__(self, db: TursoDatabase) -> None:
        self.db = db

    def save_attribution(self, result: LearningResult) -> None:
        with self.db._lock:
            conn = self.db.connection
            conn.execute("BEGIN")
            try:
                self._save_attribution(conn, result)
                conn.commit()
            except BaseException:
                conn.rollback()
                raise

    def _save_attribution(self, conn, result: LearningResult) -> None:
        attr = result.attribution
        conn.execute(
            """
            INSERT OR IGNORE INTO attribution_records(
                id,outcome_id,prediction_id,edge_ids,source_keys,reward_score,
                prediction_error,edge_deltas,source_deltas,rationale,created_at
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?)
            """,
            (
                str(attr.id),
                str(attr.outcome_id),
                str(attr.prediction_id) if attr.prediction_id else None,
                _json_dumps(list(attr.edge_ids)),
                _json_dumps(list(attr.source_keys)),
                attr.reward_score,
                attr.prediction_error,
                _json_dumps(dict(attr.edge_deltas)),
                _json_dumps(dict(attr.source_deltas)),
                _json_dumps(list(attr.rationale)),
                _iso(attr.created_at),
            ),
        )


class TursoSourceStore:
    def __init__(self, db: TursoDatabase) -> None:
        self.db = db

    def apply_utility_delta(self, source_key: str, delta: float) -> None:
        with self.db._lock:
            conn = self.db.connection
            conn.execute("BEGIN")
            try:
                self._apply_utility_delta(conn, source_key, delta)
                conn.commit()
            except BaseException:
                conn.rollback()
                raise

    def _apply_utility_delta(self, conn, source_key: str, delta: float) -> None:
        # Atomic relative update; factual authority is not commercial reward.
        conn.execute(
            "UPDATE sources SET historical_utility=max(0.0,min(1.0,historical_utility+?)) WHERE key=?",
            (delta * 0.5, source_key),
        )


def _encode_learning_result(result: LearningResult) -> str:
    data = asdict(result)
    if data["resolution"] is not None:
        prediction = data["resolution"]["prediction"]
        prediction["horizon"] = prediction["horizon"].total_seconds()
    return _json_dumps(data)


def _decode_learning_result(raw: str) -> LearningResult:
    """Rebuild the original committed result, not today's mutable projections."""
    data = _json_loads(raw, None)
    if not isinstance(data, dict):
        raise ValueError("invalid committed learning receipt")

    def ids(values):
        return [UUID(value) for value in values]

    attr = data["attribution"]
    for key in ("id", "outcome_id", "prediction_id"):
        attr[key] = _uuid(attr[key])
    attr["edge_ids"] = ids(attr["edge_ids"])
    attr["created_at"] = _dt(attr["created_at"])
    resolution = data["resolution"]
    if resolution is not None:
        pred = resolution["prediction"]
        for key in ("id", "belief_id", "action_id"):
            pred[key] = _uuid(pred[key])
        pred["edge_ids"] = ids(pred["edge_ids"])
        pred["status"] = PredictionStatus(pred["status"])
        pred["horizon"] = timedelta(seconds=pred["horizon"])
        for key in ("created_at", "resolve_by", "resolved_at"):
            pred[key] = _dt(pred[key]) if pred[key] is not None else None
        out = resolution["outcome"]
        for key in ("id", "action_id", "prediction_id"):
            out[key] = _uuid(out[key])
        out["edge_ids"] = ids(out["edge_ids"])
        out["created_at"] = _dt(out["created_at"])
        resolution = PredictionResolution(**{**resolution, "prediction": Prediction(**pred), "outcome": Outcome(**out)})
    edges = []
    for edge in data["updated_edges"]:
        for key in ("id", "source", "target"):
            edge[key] = UUID(edge[key])
        edge["evidence_ids"] = set(ids(edge["evidence_ids"]))
        edge["updated_at"] = _dt(edge["updated_at"])
        edges.append(Edge(**edge))
    rewires = []
    for rewire in data["rewire_events"]:
        rewire["id"] = UUID(rewire["id"])
        rewire["target_id"] = UUID(rewire["target_id"])
        rewire["operation"] = RewireOperation(rewire["operation"])
        rewire["evidence_ids"] = ids(rewire["evidence_ids"])
        rewire["created_at"] = _dt(rewire["created_at"])
        rewires.append(RewireEvent(**rewire))
    return LearningResult(AttributionRecord(**attr), resolution, edges, rewires,
                          ids(data["pruned_edge_ids"]), data["generalized_edge_ids"])


def _verify_learning_evidence(receipt: dict, history: dict[str, BrainEvent]) -> tuple[LearningResult, float | None]:
    """Cross-check a receipt against the canonical evidence, without repairing it.

    Do not use the event emitter or today's mutable projections as the oracle.
    This verifies recorded outcome, attribution, resolution and rewire evidence;
    it does not establish external truth or reconstruct every graph projection.
    """
    try:
        result = _decode_learning_result(receipt["result"])
        event_ids = _json_loads(receipt["event_ids"], None)
        if (not isinstance(event_ids, list) or not all(isinstance(x, str) for x in event_ids)
                or len(set(event_ids)) != len(event_ids)):
            raise ValueError("invalid receipt event identities")
        events = [history[key] for key in event_ids]
        attr = result.attribution
        outcome_id = str(receipt["outcome_id"])
        if str(attr.outcome_id) != outcome_id:
            raise ValueError("receipt outcome mismatch")

        def select(kind, aggregate_type, aggregate_id):
            matches = [e for e in events if e.event_type == kind
                       and e.aggregate_type == aggregate_type and e.aggregate_id == aggregate_id]
            if len(matches) != 1:
                raise ValueError("missing or duplicate canonical learning event")
            return matches[0].payload

        outcome = select("outcome.recorded", "outcome", attr.outcome_id)
        attribution = select("learning.attribution_recorded", "attribution", attr.id)
        expected = {
            "outcome_id": outcome_id,
            "prediction_id": str(attr.prediction_id) if attr.prediction_id else None,
            "edge_ids": [str(x) for x in attr.edge_ids],
            "source_keys": attr.source_keys,
            "reward_score": attr.reward_score,
            "prediction_error": attr.prediction_error,
            "edge_deltas": attr.edge_deltas,
            "source_deltas": attr.source_deltas,
            "source_delta_kind": "commercial_utility_not_factual_accuracy",
            "rationale": attr.rationale,
            "pruned_edge_ids": [str(x) for x in result.pruned_edge_ids],
        }
        if attribution != expected:
            raise ValueError("attribution evidence mismatch")
        error = None
        if result.resolution is not None:
            resolved = result.resolution
            pred = resolved.prediction
            original = resolved.outcome
            if (pred.id != attr.prediction_id or original.id != attr.outcome_id
                    or pred.status is not PredictionStatus.RESOLVED):
                raise ValueError("receipt prediction linkage mismatch")
            if outcome != {
                "action_id": str(original.action_id),
                "value_created": original.value_created,
                "operator_time_cost": original.operator_time_cost,
                "prediction_accuracy": original.prediction_accuracy,
                "trust_impact": original.trust_impact,
                "legal_risk": original.legal_risk,
                "prediction_id": str(original.prediction_id) if original.prediction_id else None,
                "edge_ids": [str(x) for x in original.edge_ids],
                "source_keys": original.source_keys,
            }:
                raise ValueError("outcome evidence mismatch")
            payload = select("prediction.resolved", "prediction", pred.id)
            signed = float(outcome["value_created"]) - float(payload["expected_value"])
            error = abs(signed)
            if (not isfinite(signed) or payload["outcome_id"] != outcome_id
                    or payload["expected_value"] != pred.expected_value
                    or payload["status"] != "resolved"
                    or payload["signed_error"] != signed or payload["error"] != error
                    or resolved.signed_error != signed or resolved.error != error
                    or attr.prediction_error != error
                    or payload["reward_signal"] != resolved.reward_signal):
                raise ValueError("prediction error provenance mismatch")
        elif attr.prediction_id is not None or attr.prediction_error != 0:
            raise ValueError("unexpected prediction attribution without resolution")

        rewires = [event for event in events if event.event_type == "graph.edge_rewired"]
        for rewire in result.rewire_events:
            matches = [event for event in rewires
                       if event.aggregate_type == "edge" and event.aggregate_id == rewire.target_id
                       and event.payload.get("rewire_event_id") == str(rewire.id)]
            if len(matches) != 1 or matches[0].payload != {
                "operation": str(rewire.operation), "reason": rewire.reason,
                "previous": rewire.previous, "current": rewire.current,
                "evidence_ids": [str(x) for x in rewire.evidence_ids],
                "rewire_event_id": str(rewire.id),
            }:
                raise ValueError("rewire evidence mismatch")
        if len(rewires) != len(result.rewire_events) or len(events) != 2 + len(rewires) + int(error is not None):
            raise ValueError("unexpected learning receipt event count")
        return result, error
    except (KeyError, TypeError, ValueError, AttributeError, OverflowError) as exc:
        raise ValueError("learning evidence requires reconciliation") from exc
