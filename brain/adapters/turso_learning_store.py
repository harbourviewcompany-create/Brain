from __future__ import annotations

from copy import deepcopy
from dataclasses import asdict
from datetime import timedelta
from hashlib import sha256
import json
from math import isfinite
from uuid import NAMESPACE_URL, UUID, uuid5

from ..attribution import AttributionRecord, LearningResult
from ..domain import Edge, Outcome, RewireEvent, RewireOperation, utcnow
from ..events import BrainEvent
from ..prediction import Prediction, PredictionResolution, PredictionStatus
from .turso import TursoDatabase, TursoEventStore, _dt, _iso, _json_dumps, _json_loads, _uuid
from .turso_brain_store import TursoBrainStore


class DeferredOwnershipBlocked(ValueError):
    """Global cognitive ownership prevents execution; not a failed attempt."""


class DeferredNotReady(ValueError):
    """Persisted retry control prevents an automatic execution attempt."""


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

    def _learning_topology(self, service) -> str:
        if service.predictions is not self:
            raise ValueError("learning prediction store does not match executor")
        if not isinstance(service.event_store, TursoEventStore) or service.event_store.db is not self.db:
            raise ValueError("learning ledger must share a database")
        topology = {}
        for name, store, expected in (("edges", service.edges, TursoEdgeStore),
                                      ("attributions", service.attributions, TursoAttributionStore),
                                      ("sources", service.sources, TursoSourceStore)):
            if store is not None and (not isinstance(store, expected) or store.db is not self.db):
                raise ValueError("learning stores must share a database")
            topology[name] = store is not None
        return _json_dumps(topology)

    @staticmethod
    def _outcome_request(outcome: Outcome, options: dict) -> tuple[str, str]:
        request = asdict(outcome)
        request.pop("created_at")
        canonical = _json_dumps({"version": 1, "outcome": request, "options": options})
        def invalid(token):
            raise ValueError(f"nonfinite outcome request: {token}")
        json.loads(canonical, parse_constant=invalid)
        payload = _json_dumps({"outcome": asdict(outcome), "options": options})
        return sha256(canonical.encode()).hexdigest(), payload

    @staticmethod
    def _decode_deferred(row: dict) -> tuple[Outcome, dict]:
        def invalid(token):
            raise ValueError(f"nonfinite deferred request: {token}")
        data = json.loads(row["request_payload"], parse_constant=invalid)
        if set(data) != {"outcome", "options"}:
            raise ValueError("invalid deferred request contract")
        raw, options = data["outcome"], data["options"]
        if set(options) != {"edge_ids", "prediction_id", "source_keys", "evidence_id"}:
            raise ValueError("invalid deferred learning options")
        for key in ("id", "action_id", "prediction_id"):
            raw[key] = _uuid(raw[key])
        raw["edge_ids"] = [UUID(x) for x in raw["edge_ids"]]
        raw["created_at"] = _dt(raw["created_at"])
        for key in ("prediction_id", "evidence_id"):
            options[key] = _uuid(options[key])
        if options["edge_ids"] is not None:
            options["edge_ids"] = [UUID(x) for x in options["edge_ids"]]
        outcome = Outcome(**raw)
        fingerprint, payload = TursoPredictionStore._outcome_request(outcome, options)
        expected_id = uuid5(NAMESPACE_URL, f"brain:deferred:outcome:v1:{outcome.id}")
        if (row["kind"] != "outcome_learning.v1" or row["outcome_id"] != str(outcome.id)
                or row["operation_id"] != str(expected_id)
                or row["request_sha256"] != fingerprint or row["request_payload"] != payload):
            raise ValueError("deferred operation request integrity mismatch")
        return outcome, options

    def enqueue_deferred_outcome(self, service, outcome: Outcome, *, edge_ids=None,
                                 prediction_id=None, source_keys=None, evidence_id=None) -> str:
        """Durable ingress; allowed during cognition, but never executes learning."""
        topology = self._learning_topology(service)
        options = dict(edge_ids=edge_ids, prediction_id=prediction_id,
                       source_keys=source_keys, evidence_id=evidence_id)
        fingerprint, payload = self._outcome_request(outcome, options)
        operation_id = str(uuid5(NAMESPACE_URL, f"brain:deferred:outcome:v1:{outcome.id}"))
        with self.db._lock:
            conn = self.db.connection
            conn.execute("BEGIN")
            try:
                conn.execute(
                    """INSERT INTO brain_deferred_operations
                       (operation_id,kind,outcome_id,request_sha256,request_payload,topology,state,accepted_at)
                       VALUES (?,'outcome_learning.v1',?,?,?,?,'pending',?)
                       ON CONFLICT(operation_id) DO NOTHING""",
                    (operation_id, str(outcome.id), fingerprint, payload, topology, _iso(utcnow())),
                )
                row = self.db.fetchone(
                    "SELECT * FROM brain_deferred_operations WHERE operation_id=?", (operation_id,))
                if row is None or row["request_sha256"] != fingerprint or row["topology"] != topology:
                    raise ValueError("deferred operation identity conflicts with accepted request")
                self._decode_deferred(row)
                receipt = self.db.fetchone("SELECT request_sha256 FROM brain_learning_receipts WHERE outcome_id=?",
                                           (str(outcome.id),))
                if receipt is not None and receipt["request_sha256"] != fingerprint:
                    raise ValueError("deferred request conflicts with committed learning receipt")
                if row["state"] == "completed" and receipt is None:
                    raise ValueError("completed deferred operation missing learning receipt")
                conn.commit()
                return operation_id
            except BaseException:
                conn.rollback()
                raise

    def deferred_status(self) -> dict[str, int]:
        counts = {"pending": 0, "completed": 0}
        for row in self.db.fetchall("SELECT state,count(*) AS n FROM brain_deferred_operations GROUP BY state"):
            counts[row["state"]] = int(row["n"])
        return counts

    def deferred_retry_status(self) -> dict[str, int]:
        counts = {"waiting": 0, "blocked": 0}
        for row in self.db.fetchall(
            """SELECT r.state,count(*) AS n FROM brain_deferred_retry_control r
               JOIN brain_deferred_operations o ON o.operation_id=r.operation_id
               WHERE o.state='pending' GROUP BY r.state"""
        ):
            counts[row["state"]] = int(row["n"])
        return counts

    def _retry_control(self, operation_id: str) -> dict | None:
        return self.db.fetchone(
            "SELECT * FROM brain_deferred_retry_control WHERE operation_id=?", (operation_id,))

    def _record_deferred_failure(self, selected: dict, prior: dict | None, *,
                                 integrity: bool, reason: str) -> None:
        """Record a bounded failure only after reconciling the persisted state.

        A concurrent successful attempt or changed retry generation wins.
        Never count ownership contention or overwrite a committed receipt.
        """
        with self.db._lock:
            conn = self.db.connection
            conn.execute("BEGIN")
            try:
                gate = conn.execute(
                    """UPDATE brain_cognition_owner SET generation=generation
                       WHERE singleton=1 AND owner IS NULL
                       AND NOT EXISTS (SELECT 1 FROM brain_sensory_inbox
                                       WHERE status IN ('processing','failed'))
                       RETURNING generation"""
                ).fetchall()
                current = self.db.fetchone(
                    "SELECT * FROM brain_deferred_operations WHERE operation_id=?",
                    (selected["operation_id"],))
                control = self._retry_control(selected["operation_id"])
                if not gate or current != selected or control != prior or current["state"] != "pending":
                    conn.rollback()
                    return
                receipt = self.db.fetchone("SELECT outcome_id FROM brain_learning_receipts WHERE outcome_id=?",
                                           (current["outcome_id"],))
                # A receipt with an uncompleted operation needs independent
                # reconciliation, not another blind learning attempt.
                if receipt is not None:
                    integrity, reason = True, "receipt_reconciliation_required"
                failures = min(3, (prior["failures"] if prior else 0) + 1)
                blocked = integrity or failures >= 3
                now = utcnow()
                conn.execute(
                    """INSERT INTO brain_deferred_retry_control
                       (operation_id,failures,state,retry_after,reason,updated_at)
                       VALUES (?,?,?,?,?,?) ON CONFLICT(operation_id) DO UPDATE SET
                       failures=excluded.failures,state=excluded.state,
                       retry_after=excluded.retry_after,reason=excluded.reason,
                       updated_at=excluded.updated_at""",
                    (current["operation_id"], failures, "blocked" if blocked else "waiting",
                     None if blocked else _iso(now + timedelta(seconds=5 * 2 ** (failures - 1))),
                     reason, _iso(now)),
                )
                conn.commit()
            except BaseException:
                conn.rollback()
                raise

    def execute_deferred_outcome(self, service, operation_id: str) -> LearningResult:
        topology = self._learning_topology(service)
        row = self.db.fetchone("SELECT * FROM brain_deferred_operations WHERE operation_id=?",
                               (operation_id,))
        if row is None:
            raise ValueError("deferred operation not found")
        # An incorrectly configured worker is a systemic fault, not poison work.
        if row["topology"] != topology:
            raise ValueError("deferred execution conflicts with accepted topology")
        prior = self._retry_control(operation_id)
        try:
            outcome, options = self._decode_deferred(row)
        except (ValueError, TypeError, KeyError, AttributeError):
            self._record_deferred_failure(row, prior, integrity=True,
                                          reason="request_integrity")
            raise
        try:
            return self.record_outcome_atomic(service, outcome, **options)
        except (DeferredOwnershipBlocked, DeferredNotReady):
            raise
        except Exception:
            # Unknown execution failures are bounded, not presumed transient.
            # Persist a fixed code, never exception text or stimulus content.
            self._record_deferred_failure(row, prior, integrity=False,
                                          reason="execution_failed")
            raise

    def drain_deferred_outcome(self, service) -> LearningResult | None:
        """Select one eligible local operation; blocked work remains preserved."""
        row = self.db.fetchone(
            """SELECT o.operation_id FROM brain_deferred_operations o
               LEFT JOIN brain_deferred_retry_control r ON r.operation_id=o.operation_id
               WHERE o.state='pending'
               AND (r.operation_id IS NULL OR (r.state='waiting' AND r.retry_after<=?))
               ORDER BY o.accepted_at,o.operation_id LIMIT 1""", (_iso(utcnow()),))
        if row is None:
            return None
        return self.execute_deferred_outcome(service, row["operation_id"])

    def _finish_deferred(self, conn, row: dict | None, outcome: Outcome) -> None:
        if row is None:
            return
        receipt = self.db.fetchone("SELECT request_sha256 FROM brain_learning_receipts WHERE outcome_id=?",
                                   (str(outcome.id),))
        if receipt is None or receipt["request_sha256"] != row["request_sha256"]:
            raise ValueError("deferred completion requires exact learning receipt")
        if row["state"] == "completed":
            return
        changed = conn.execute(
            """UPDATE brain_deferred_operations SET state='completed',completed_at=?
               WHERE operation_id=? AND state='pending' AND request_sha256=? RETURNING operation_id""",
            (_iso(utcnow()), row["operation_id"], row["request_sha256"]),
        ).fetchall()
        if len(changed) != 1:
            raise ValueError("deferred completion lost operation identity")

    def record_outcome_atomic(self, service, outcome: Outcome, **kwargs) -> LearningResult:
        """Commit learning, canonical evidence, receipt and any deferred completion."""
        topology = self._learning_topology(service)
        fingerprint, _ = self._outcome_request(outcome, kwargs)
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
                    raise DeferredOwnershipBlocked("learning blocked by unresolved cognitive ownership")
                deferred = self.db.fetchone(
                    "SELECT * FROM brain_deferred_operations WHERE outcome_id=?", (str(outcome.id),))
                if deferred is not None:
                    accepted, options = self._decode_deferred(deferred)
                    if deferred["request_sha256"] != fingerprint or deferred["topology"] != topology:
                        raise ValueError("deferred execution conflicts with accepted request or topology")
                    outcome, kwargs = accepted, options
                receipt = self.db.fetchone(
                    "SELECT outcome_id,request_sha256,result,event_ids FROM brain_learning_receipts WHERE outcome_id=?",
                    (str(outcome.id),),
                )
                if deferred is not None and deferred["state"] == "completed" and receipt is None:
                    raise ValueError("completed deferred operation missing learning receipt")
                if receipt is not None:
                    if receipt["request_sha256"] != fingerprint:
                        raise ValueError("learning outcome identity conflicts with committed receipt")
                    result, _ = _verify_learning_evidence(
                        receipt, {str(e.id): e for e in service.event_store.read_all()},
                    )
                    self._finish_deferred(conn, deferred, outcome)
                    conn.commit()
                    return result
                if deferred is not None:
                    control = self._retry_control(deferred["operation_id"])
                    if control is not None and (control["state"] == "blocked"
                            or _dt(control["retry_after"]) > utcnow()):
                        raise DeferredNotReady("deferred operation requires retry window or reconciliation")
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
                graph_transitions = []
                if service.edges is not None:
                    graph_transitions = service.edges._apply_learning_graph(
                        conn, outcome, result, history, kwargs.get("evidence_id"), rate,
                    )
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
                for payload in graph_transitions:
                    emit(BrainEvent("graph.edge_learned.v1", "edge", UUID(payload["edge_id"]),
                                    payload, id=UUID(payload["event_id"]), correlation_id=outcome.id))
                    TursoBrainStore._advance_graph_head(conn, UUID(payload["edge_id"]),
                                                        UUID(payload["event_id"]), payload["current"], payload)
                conn.execute(
                    """INSERT INTO brain_learning_receipts(outcome_id,request_sha256,result,event_ids,committed_at)
                       VALUES (?,?,?,?,?)""",
                    (str(outcome.id), fingerprint, _encode_learning_result(result, graph_transitions),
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
                self._finish_deferred(conn, deferred, outcome)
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

    @classmethod
    def _insert_cycle_forecast(cls, conn, prediction: Prediction) -> BrainEvent:
        """Connection-scoped new forecast. Outer owned cycle commits or rolls back."""
        from ..learning import _prediction_payload

        if prediction.status is not PredictionStatus.OPEN:
            raise ValueError("cycle forecast must start open")
        inserted = conn.execute(
            """INSERT INTO predictions(
               id,statement,expected_value,confidence,horizon_seconds,belief_id,action_id,
               edge_ids,source_keys,status,created_at,resolve_by,resolved_at,metadata
               ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id""",
            cls._values(prediction),
        ).fetchall()
        if len(inserted) != 1:
            raise ValueError("cycle forecast projection not inserted")
        event = BrainEvent("prediction.created", "prediction", prediction.id,
                           _prediction_payload(prediction),
                           id=uuid5(NAMESPACE_URL, f"brain:prediction:create:v1:{prediction.id}"),
                           occurred_at=prediction.created_at)
        cls._insert_event(conn, event)
        return event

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
        # Both public legacy edge adapters share the exact same audited creation.
        TursoBrainStore(db=self.db).upsert_edge(edge)

    def delete_edge(self, edge_id: UUID) -> None:
        raise ValueError("edge pruning requires an audited graph transaction")

    def _apply_learning_graph(self, conn, outcome: Outcome, result: LearningResult,
                              history: list[BrainEvent], evidence_id: UUID | None, rate: float) -> list[dict]:
        """Persist full graph transitions inside the existing learning transaction.

        Reward and analogy change pathway utility, not factual confidence or
        supporting evidence. Preserve legacy references without reclassifying
        them as verified; new outcome IDs belong only in causal provenance.
        """
        updates = {edge.id: edge for edge in result.updated_edges}
        pruned = set(result.pruned_edge_ids)
        rewires = {event.target_id: event for event in result.rewire_events}
        touched = set(updates) | pruned
        if (len(updates) != len(result.updated_edges) or len(pruned) != len(result.pruned_edge_ids)
                or updates.keys() & pruned or len(rewires) != len(result.rewire_events)
                or touched != set(rewires)):
            raise ValueError("learning graph transition identities conflict")
        if evidence_id is not None and self.db.fetchone(
                "SELECT id FROM evidence WHERE id=?", (str(evidence_id),)) is None:
            raise ValueError("learning context evidence reference requires reconciliation")
        transitions = []
        for edge_id in sorted(touched, key=str):
            head = TursoBrainStore._graph_head(self.db, edge_id, history)
            previous = head["current"]
            if previous is None:
                raise ValueError("learning edge missing or retired; reconciliation required")
            rewire = rewires[edge_id]
            if rewire.previous.get("weight") != previous["weight"]:
                raise ValueError("stale learning edge weight")
            if edge_id in updates:
                edge = updates[edge_id]
                if (str(edge.source), str(edge.target), edge.relation, edge.confidence) != (
                        previous["source"], previous["target"], previous["relation"], previous["confidence"]):
                    raise ValueError("learning cannot change relationship identity or factual confidence")
                # The existing engine mixes outcome IDs with evidence IDs.
                # Keep only already committed links; record the outcome and
                # optional evidence context separately in the canonical event.
                edge.evidence_ids = {UUID(x) for x in previous["evidence_ids"]}
                TursoBrainStore._write_graph_edge(conn, edge, previous["evidence_ids"])
                current = TursoBrainStore._graph_state(
                    self.db.fetchone("SELECT * FROM graph_edges WHERE id=?", (str(edge_id),)))
            else:
                if str(rewire.operation) != str(RewireOperation.PRUNE_EDGE):
                    raise ValueError("pruning requires an explicit rewire")
                removed = conn.execute("DELETE FROM graph_edges WHERE id=? RETURNING id", (str(edge_id),)).fetchall()
                if len(removed) != 1:
                    raise ValueError("learning edge prune failed")
                current = None
            TursoBrainStore._write_rewire_record(conn, rewire)
            delta = (current["weight"] if current else 0.0) - previous["weight"]
            if result.attribution.edge_deltas.get(str(edge_id)) != delta:
                raise ValueError("learning graph delta mismatch")
            transitions.append({
                "contract": "brain-graph-learning-v1", "edge_id": str(edge_id),
                "event_id": str(uuid5(NAMESPACE_URL, f"brain:graph:learning:v1:{outcome.id}:{edge_id}")),
                "outcome_id": str(outcome.id), "attribution_id": str(result.attribution.id),
                "prediction_id": str(result.attribution.prediction_id) if result.attribution.prediction_id else None,
                "rewire_event_id": str(rewire.id), "operation": str(rewire.operation),
                "reason": rewire.reason, "actor_scope": "outcome_attribution",
                "knowledge_status": "utility_adjustment_not_factual_verification",
                "context_evidence_id": str(evidence_id) if evidence_id else None,
                "effective_learning_rate": rate, "previous": previous, "current": current,
                **TursoBrainStore._next_graph_revision(edge_id, head, current),
                "historical_provenance": "prior_state_not_independently_certified",
            })
        return transitions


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


def _encode_learning_result(result: LearningResult, graph_transitions: list[dict] | None = None) -> str:
    data = asdict(result)
    if graph_transitions is not None:
        data["graph_transitions_v1"] = graph_transitions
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
        transitions = _json_loads(receipt["result"], {}).get("graph_transitions_v1")
        graph_events = [event for event in events if event.event_type == "graph.edge_learned.v1"]
        if transitions is not None:
            if not isinstance(transitions, list) or len(transitions) != len(graph_events):
                raise ValueError("graph transition receipt mismatch")
            updated = {str(edge.id): edge for edge in result.updated_edges}
            pruned = {str(x) for x in result.pruned_edge_ids}
            rewire_by_edge = {str(x.target_id): x for x in result.rewire_events}
            seen = set()
            for transition in transitions:
                edge_id = transition["edge_id"]
                if edge_id in seen or edge_id not in rewire_by_edge:
                    raise ValueError("duplicate or unknown graph transition")
                seen.add(edge_id)
                rewire = rewire_by_edge[edge_id]
                event_id = uuid5(NAMESPACE_URL, f"brain:graph:learning:v1:{outcome_id}:{edge_id}")
                matches = [event for event in graph_events if event.id == event_id]
                prior, current = transition["previous"], transition["current"]
                number = transition.get("revision_number")
                if number is None:
                    expected_prior = TursoBrainStore._graph_digest(prior)
                    expected_current = TursoBrainStore._graph_digest(current) if current else None
                else:
                    if type(number) is not int or number < 1 or transition["previous_revision_number"] != number - 1:
                        raise ValueError("invalid graph revision number")
                    expected_prior = (TursoBrainStore._revision_token(edge_id, number - 1, prior)
                                      if number > 1 else TursoBrainStore._graph_digest(prior))
                    expected_current = TursoBrainStore._revision_token(edge_id, number, current)
                    if (number == 1) != (transition["previous_event_id"] is None):
                        raise ValueError("invalid graph predecessor")
                if (len(matches) != 1 or matches[0].payload != transition
                        or matches[0].aggregate_type != "edge" or str(matches[0].aggregate_id) != edge_id
                        or str(matches[0].correlation_id) != outcome_id
                        or transition["event_id"] != str(event_id)
                        or transition["outcome_id"] != outcome_id
                        or transition["attribution_id"] != str(attr.id)
                        or transition["rewire_event_id"] != str(rewire.id)
                        or transition["operation"] != str(rewire.operation)
                        or transition["reason"] != rewire.reason
                        or transition["knowledge_status"] != "utility_adjustment_not_factual_verification"
                        or transition["previous_revision"] != expected_prior
                        or transition["revision"] != expected_current
                        or prior["id"] != edge_id or prior["weight"] != rewire.previous.get("weight")):
                    raise ValueError("canonical graph transition mismatch")
                if current is None:
                    if edge_id not in pruned:
                        raise ValueError("graph prune evidence mismatch")
                else:
                    edge = updated[edge_id]
                    expected_state = {"id": str(edge.id), "source": str(edge.source), "target": str(edge.target),
                                      "relation": edge.relation, "weight": edge.weight, "confidence": edge.confidence,
                                      "evidence_ids": sorted(str(x) for x in edge.evidence_ids),
                                      "updated_at": _iso(edge.updated_at)}
                    if current != expected_state or current["evidence_ids"] != prior["evidence_ids"]:
                        raise ValueError("graph current-state evidence mismatch")
            if seen != set(updated) | pruned:
                raise ValueError("incomplete graph transition evidence")
        elif graph_events:
            raise ValueError("graph transition missing from learning receipt")
        if (len(rewires) != len(result.rewire_events)
                or len(events) != 2 + len(rewires) + len(graph_events) + int(error is not None)):
            raise ValueError("unexpected learning receipt event count")
        return result, error
    except (KeyError, TypeError, ValueError, AttributeError, OverflowError) as exc:
        raise ValueError("learning evidence requires reconciliation") from exc
