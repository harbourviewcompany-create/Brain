"""Durable, single-claim sensory ingress for the libSQL/SQLite runtime.

Queue acceptance and its canonical audit event commit together. A completed
cycle journal and terminal queue status commit together. The intervening
cognitive event writes are NOT atomic with the journal: never automatically
retry an ambiguous processing/failed item until reconciliation is implemented.
"""
from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any
from uuid import UUID, uuid4

from ..events import BrainEvent
from .turso import TursoDatabase, TursoEventStore, _iso, _json_dumps, _json_loads, _rows


class SensoryClaimConflict(RuntimeError):
    """A queue transition did not match its active claim."""


class TursoSensoryInbox:
    records_enqueue_event = True

    def __init__(self, db: TursoDatabase) -> None:
        self.db = db

    @contextmanager
    def _transaction(self):
        with self.db._lock:
            conn = self.db.connection
            conn.execute("BEGIN")
            try:
                yield conn
                conn.commit()
            except BaseException:
                conn.rollback()
                raise

    @staticmethod
    def _now() -> str:
        return _iso(datetime.now(timezone.utc))

    def acquire_execution(self) -> tuple[str, int] | None:
        """Acquire a durable exclusive heartbeat reservation, never steal it."""
        owner = str(uuid4())
        with self._transaction() as conn:
            rows = conn.execute(
                """UPDATE brain_cognition_owner
                   SET owner=?,generation=generation+1,acquired_at=?
                   WHERE singleton=1 AND owner IS NULL
                   AND NOT EXISTS (SELECT 1 FROM brain_sensory_inbox
                                   WHERE status IN ('processing','failed'))
                   RETURNING generation""",
                (owner, self._now()),
            ).fetchall()
        return (owner, int(rows[0][0])) if rows else None

    def release_execution(self, reservation: tuple[str, int]) -> None:
        """Only the exact clean owner may release; unresolved work blocks it."""
        with self._transaction() as conn:
            rows = conn.execute(
                """UPDATE brain_cognition_owner SET owner=NULL,acquired_at=NULL
                   WHERE singleton=1 AND owner=? AND generation=?
                   AND NOT EXISTS (SELECT 1 FROM brain_sensory_inbox
                                   WHERE status IN ('processing','failed'))
                   RETURNING generation""", reservation,
            ).fetchall()
            if len(rows) != 1:
                raise SensoryClaimConflict("execution release requires exact owner and reconciled queue")

    def execution_status(self) -> dict[str, Any]:
        row = self.db.fetchone("SELECT generation,owner,acquired_at FROM brain_cognition_owner WHERE singleton=1")
        if row is None:
            raise SensoryClaimConflict("execution ownership record unavailable")
        counts = self.stats()
        return {"generation": int(row["generation"]), "held": row["owner"] is not None,
                "acquired_at": row["acquired_at"],
                "reconciliation_required": counts["processing"] + counts["failed"] > 0}

    def reconciliation_report(self, *, limit: int = 20) -> dict[str, Any]:
        """Read-only offline forensic report; never grants authority to retry.

        Only hot event rows are consulted, so missing evidence is inconclusive
        (archived events and concurrent activity may change the view). Return
        identities/counts only; do not expose stimulus contents or credentials.
        """
        if type(limit) is not int or not 1 <= limit <= 100:
            raise ValueError("reconciliation limit must be 1..100")
        items = self.db.fetchall(
            """SELECT id,status,attempts,claimed_at FROM brain_sensory_inbox
               WHERE status IN ('processing','failed') ORDER BY created_at,id LIMIT ?""",
            (limit,),
        )
        for item in items:
            # json_extract deliberately matches the persisted claim attempt,
            # not text resemblance or a neighboring observation.
            cycles = self.db.fetchall(
                """SELECT DISTINCT correlation_id FROM brain_events
                   WHERE event_type='observation.received'
                   AND json_extract(payload,'$.metadata.inbox_id')=?
                   AND json_extract(payload,'$.metadata.claim_attempt')=?
                   AND correlation_id IS NOT NULL LIMIT 101""",
                (item["id"], item["attempts"]),
            )
            item["cycle_ids"] = [row["correlation_id"] for row in cycles[:100]]
            item["cycle_list_truncated"] = len(cycles) > 100
            item["completion_markers"] = []
            for cycle_id in item["cycle_ids"]:
                count = self.db.fetchone(
                    """SELECT count(*) AS n FROM brain_events
                       WHERE correlation_id=? AND event_type='cycle.completed'""",
                    (cycle_id,),
                )
                item["completion_markers"].append({"cycle_id": cycle_id, "count": int(count["n"])})
            item["journal_present"] = self.get_cycle(UUID(item["id"])) is not None
            item["safe_to_replay"] = False
        return {"ownership": self.execution_status(), "items": items,
                "hot_events_only": True, "consistent_snapshot": False,
                "automatic_recovery_authorized": False}

    def enqueue(
        self, *, source_key: str, content: str, claim: str,
        payload: dict[str, Any] | None = None,
    ) -> UUID:
        item_id = uuid4()
        now = self._now()
        payload = dict(payload or {})
        event = BrainEvent(
            "signal.enqueued", "sensory_inbox", item_id,
            {"source_key": source_key, "content": content, "claim": claim, "payload": payload},
        )
        with self._transaction() as conn:
            conn.execute(
                """INSERT INTO brain_sensory_inbox
                   (id,source_key,content,claim,payload,status,available_at,created_at)
                   VALUES (?,?,?,?,?,'pending',?,?)""",
                (str(item_id), source_key, content, claim, _json_dumps(payload), now, now),
            )
            conn.execute("INSERT INTO brain_event_ids(id,occurred_at) VALUES (?,?)",
                         (str(event.id), _iso(event.occurred_at)))
            conn.execute(
                """INSERT INTO brain_events
                   (id,event_type,aggregate_type,aggregate_id,causation_id,correlation_id,payload,occurred_at)
                   VALUES (?,?,?,?,?,?,?,?)""",
                TursoEventStore._event_values(event),
            )
            conn.execute(
                """INSERT INTO brain_event_type_counts(event_type,event_count) VALUES (?,1)
                   ON CONFLICT(event_type) DO UPDATE SET event_count=event_count+1""",
                (event.event_type,),
            )
        return item_id

    def claim_next(self) -> dict[str, Any] | None:
        now = self._now()
        with self._transaction() as conn:
            # Single conditional database write; no process-local select/claim gap.
            rows = _rows(conn.execute(
                """UPDATE brain_sensory_inbox SET status='processing', attempts=attempts+1, claimed_at=?
                   WHERE id=(SELECT id FROM brain_sensory_inbox
                             WHERE status='pending' AND available_at<=?
                             ORDER BY available_at,created_at,id LIMIT 1)
                   AND status='pending' RETURNING *""", (now, now),
            ))
        if not rows:
            return None
        item = rows[0]
        item["id"] = UUID(str(item["id"]))
        item["payload"] = _json_loads(item["payload"], {})
        return item

    def complete_cycle(self, item: dict[str, Any], result: Any) -> None:
        now = self._now()
        item_id, attempt = str(item["id"]), int(item["attempts"])
        with self._transaction() as conn:
            changed = conn.execute(
                """UPDATE brain_sensory_inbox SET status='completed', completed_at=?,last_error=NULL
                   WHERE id=? AND attempts=? AND status='processing' RETURNING id""",
                (now, item_id, attempt),
            ).fetchall()
            if len(changed) != 1:
                raise SensoryClaimConflict("completion requires the active processing claim")
            conn.execute(
                """INSERT INTO brain_cognitive_cycle_journal
                   (inbox_id,cycle_id,claim_attempt,result,completed_at) VALUES (?,?,?,?,?)""",
                (item_id, str(result.cycle_id), attempt, _json_dumps(result), now),
            )

    def fail_claim(self, item: dict[str, Any], error: str) -> None:
        # The cycle may have appended events before failing. Retain the item
        # and refuse implicit reprocessing until event reconciliation exists.
        with self._transaction() as conn:
            conn.execute(
                """UPDATE brain_sensory_inbox SET status='failed',completed_at=?,last_error=?
                   WHERE id=? AND attempts=? AND status='processing'""",
                (self._now(), error[:4000], str(item["id"]), int(item["attempts"])),
            )

    def get_cycle(self, inbox_id: UUID) -> dict[str, Any] | None:
        row = self.db.fetchone(
            "SELECT * FROM brain_cognitive_cycle_journal WHERE inbox_id=?", (str(inbox_id),),
        )
        if row:
            row["result"] = _json_loads(row["result"], {})
        return row

    def stats(self) -> dict[str, int]:
        counts = dict.fromkeys(("pending", "processing", "completed", "failed", "total"), 0)
        for row in self.db.fetchall("SELECT status,count(*) AS n FROM brain_sensory_inbox GROUP BY status"):
            counts[str(row["status"])] = int(row["n"])
            counts["total"] += int(row["n"])
        return counts

    def pending_count(self) -> int:
        return self.stats()["pending"]
