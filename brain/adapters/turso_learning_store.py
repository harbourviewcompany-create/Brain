from __future__ import annotations

from datetime import timedelta
from uuid import NAMESPACE_URL, UUID, uuid5

from ..attribution import LearningResult
from ..domain import Edge, utcnow
from ..events import BrainEvent
from ..prediction import Prediction, PredictionStatus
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

    def save(self, prediction: Prediction) -> None:
        self.db.execute(
            """
            INSERT INTO predictions(
                id,statement,expected_value,confidence,horizon_seconds,belief_id,action_id,
                edge_ids,source_keys,status,created_at,resolve_by,resolved_at,metadata
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET statement=excluded.statement,
                expected_value=excluded.expected_value,confidence=excluded.confidence,
                horizon_seconds=excluded.horizon_seconds,belief_id=excluded.belief_id,
                action_id=excluded.action_id,edge_ids=excluded.edge_ids,
                source_keys=excluded.source_keys,status=excluded.status,
                resolve_by=excluded.resolve_by,resolved_at=excluded.resolved_at,
                metadata=excluded.metadata
            """, self._values(prediction),
        )
        self.db.commit()

    def create_with_event(self, prediction: Prediction, event_store, payload: dict) -> None:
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
        updated_at = edge.updated_at or utcnow()
        self.db.execute(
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
        self.db.commit()

    def delete_edge(self, edge_id: UUID) -> None:
        self.db.execute("DELETE FROM graph_edges WHERE id=?", (str(edge_id),))
        self.db.commit()


class TursoAttributionStore:
    def __init__(self, db: TursoDatabase) -> None:
        self.db = db

    def save_attribution(self, result: LearningResult) -> None:
        attr = result.attribution
        self.db.execute(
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
        self.db.commit()


class TursoSourceStore:
    def __init__(self, db: TursoDatabase) -> None:
        self.db = db

    def apply_utility_delta(self, source_key: str, delta: float) -> None:
        # Atomic relative update; factual authority is not commercial reward.
        self.db.execute(
            "UPDATE sources SET historical_utility=max(0.0,min(1.0,historical_utility+?)) WHERE key=?",
            (delta * 0.5, source_key),
        )
        self.db.commit()
