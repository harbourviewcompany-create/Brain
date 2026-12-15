"""Durable, single-claim sensory ingress for the libSQL/SQLite runtime.

Queue acceptance and its canonical audit event commit together. A completed
cycle journal and terminal queue status commit together. Fenced heartbeat
cycles stage core events before a short atomic commit. Legacy/direct callers
and post-cycle learning remain outside that contract; no automatic retry.
"""
from __future__ import annotations

import os
from contextlib import contextmanager
from hashlib import sha256
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from typing import Any
from uuid import NAMESPACE_URL, UUID, uuid4, uuid5

from ..endogenous import seed_foundational_beliefs
from ..events import BrainEvent
from ..projections import default_projection_engine
from ..sensory_inbox import InboxItem, SignalIdempotencyConflict
from ..runtime_attestation import CONTRACT, MAX_CHALLENGE_SECONDS, sign_checkpoint, valid_nonce
from .turso import TursoDatabase, TursoEventStore, _iso, _json_dumps, _json_loads, _rows


class SensoryClaimConflict(RuntimeError):
    """A queue transition did not match its active claim."""


# Core-cycle authority covers only events emitted by CognitiveCycle.process.
# An active execution reservation does not authorize arbitrary graph, learning
# or prediction records. Those require their own persistence contracts.
CORE_CYCLE_EVENT_TYPES = frozenset({
    "observation.received", "attention.scored",
    "memory.working_stored", "memory.working_evicted",
    "evidence.created", "belief.created", "belief.updated",
    "contradiction.detected", "cognitive_task.selected", "cycle.completed",
    "homeostasis.budget_pressure_updated",
    # Helpers invoked by CognitiveCycle.process (not just inline BrainEvent calls).
    "perception.encoded", "theory_of_mind.belief_attributed",
    "hedonic.outcome_registered", "hedonic.pain_registered", "affect.appraised",
    "circadian.phase_changed", "circadian.forced_wake", "executive.arbitrated",
    "capital.metabolized", "capital.starvation", "capital.fed",
})

# Explicit bindings prevent a valid event type from modifying another aggregate.
CORE_OBSERVATION_EVENTS = frozenset({
    "observation.received", "attention.scored", "memory.working_stored",
    "perception.encoded", "theory_of_mind.belief_attributed", "affect.appraised",
})
CORE_BELIEF_EVENTS = frozenset({
    "belief.created", "belief.updated", "contradiction.detected",
    "hedonic.outcome_registered", "hedonic.pain_registered",
})
CORE_CYCLE_AGGREGATE_EVENTS = frozenset({
    "cycle.completed", "circadian.phase_changed", "circadian.forced_wake",
    "executive.arbitrated",
})


PROGRESS_PHASES = frozenset({
    "reserved", "rehydrating", "bootstrapping", "checking_queue",
    "claim_processing", "staging", "computing", "committing",
    "committed", "post_cycle", "endogenous", "tick_finished", "released",
    "observation.received", "attention.scored", "memory.working_stored",
    "evidence.created", "belief.updated", "contradiction.detected",
    "cognitive_task.selected", "cycle.completed",
})
STAGED_PROGRESS_PHASES = PROGRESS_PHASES & CORE_CYCLE_EVENT_TYPES
PROGRESS_FRESH_SECONDS = 30


class StagedCycleEvents:
    """Private core-cycle event buffer, never an independent durable writer."""
    def __init__(self, history: list[BrainEvent], revision: int,
                 belief_rows: dict[str, dict[str, Any]] | None = None) -> None:
        self.history = history
        self.revision = revision
        self.belief_rows = belief_rows or {}
        self.events: list[BrainEvent] = []
        self.progress = None

    def append(self, event: BrainEvent) -> None:
        self.events.append(event)
        if self.progress is not None and event.event_type in STAGED_PROGRESS_PHASES:
            self.progress(event)

    def read_all(self) -> list[BrainEvent]:
        return self.history + self.events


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
            if rows:
                self._append_progress(conn, int(rows[0][0]), "reserved")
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
            self._append_progress(conn, reservation[1], "released")

    @staticmethod
    def _append_progress(conn, generation: int, phase: str, inbox_id=None, cycle_id=None) -> None:
        conn.execute(
            """INSERT INTO brain_execution_progress
               (generation,sequence,phase,inbox_id,cycle_id,recorded_at)
               SELECT ?,coalesce(max(sequence),0)+1,?,?,?,
                      strftime('%Y-%m-%dT%H:%M:%fZ','now')
               FROM brain_execution_progress WHERE generation=?""",
            (generation, phase, str(inbox_id) if inbox_id else None,
             str(cycle_id) if cycle_id else None, generation),
        )

    def report_progress(self, reservation: tuple[str, int], phase: str, *,
                        inbox_id: UUID | None = None, cycle_id: UUID | None = None) -> None:
        """Record cooperative execution milestones; never renew or steal ownership."""
        if phase not in PROGRESS_PHASES - {"reserved", "released"}:
            raise ValueError("unsupported execution phase")
        with self._transaction() as conn:
            self._fence(conn, reservation)
            if inbox_id is not None:
                claim = conn.execute(
                    "SELECT 1 FROM brain_sensory_inbox WHERE id=? AND status IN ('processing','completed')",
                    (str(inbox_id),),
                ).fetchone()
                if claim is None:
                    raise SensoryClaimConflict("progress requires a recorded claim")
            self._append_progress(conn, reservation[1], phase, inbox_id, cycle_id)
            self._answer_progress_challenge(conn, reservation[1])

    def issue_progress_challenge(self, nonce: str) -> dict[str, int]:
        """Privileged DB-side operator only; not exposed on the HTTP API.

        Issue against the active generation, or the next generation if idle.
        No ownership mutation, retry authority or fabricated checkpoint.
        The independent verifier must retain the nonce, baseline and local time.
        """
        if not valid_nonce(nonce):
            raise ValueError("invalid challenge nonce")
        with self._transaction() as conn:
            # Serialize challenge issuance against the owner and its progress.
            rows = conn.execute(
                """UPDATE brain_cognition_owner SET generation=generation
                   WHERE singleton=1 RETURNING generation,owner"""
            ).fetchall()
            if len(rows) != 1:
                raise SensoryClaimConflict("execution ownership record unavailable")
            generation, owner = int(rows[0][0]), rows[0][1]
            if owner is None:
                generation += 1
            sequence = int(conn.execute(
                "SELECT coalesce(max(sequence),0) FROM brain_execution_progress WHERE generation=?",
                (generation,),
            ).fetchone()[0])
            try:
                conn.execute(
                    """INSERT INTO brain_execution_challenges
                       (generation,nonce,minimum_sequence,issued_at)
                       VALUES (?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))""",
                    (generation, nonce, sequence),
                )
            except Exception as exc:
                raise SensoryClaimConflict("challenge issuance unsuccessful") from exc
            return {"generation": generation, "minimum_sequence": sequence}

    @staticmethod
    def _answer_progress_challenge(conn, generation: int) -> None:
        # The signing key is optional and must be provisioned exclusively to
        # an authorized executing worker. No key or invalid key => no proof.
        key = os.environ.get("BRAIN_EXECUTION_ATTESTATION_PRIVATE_KEY_HEX", "")
        if not key:
            return
        rows = _rows(conn.execute(
            """SELECT c.nonce,p.sequence,p.phase,p.recorded_at
               FROM brain_execution_challenges c
               JOIN brain_execution_progress p ON p.generation=c.generation
               WHERE c.generation=? AND c.receipt IS NULL
                 AND p.sequence>c.minimum_sequence
                 AND p.sequence=(SELECT max(sequence) FROM brain_execution_progress WHERE generation=?)
                 AND (julianday('now')-julianday(c.issued_at))*86400 BETWEEN 0 AND ?""",
            (generation, generation, MAX_CHALLENGE_SECONDS),
        ))
        if not rows:
            return
        row = rows[0]
        receipt = {"contract": CONTRACT, "nonce": row["nonce"], "generation": generation,
                   "sequence": int(row["sequence"]), "phase": row["phase"],
                   "recorded_at": row["recorded_at"]}
        try:
            signature = sign_checkpoint(key, receipt)
        except (ValueError, TypeError):
            return
        conn.execute(
            """UPDATE brain_execution_challenges SET receipt=?,signature=?
               WHERE generation=? AND nonce=? AND receipt IS NULL""",
            (_json_dumps(receipt), signature, generation, row["nonce"]),
        )

    def get_progress_attestation(self, nonce: str) -> dict[str, Any] | None:
        if not valid_nonce(nonce):
            raise ValueError("invalid challenge nonce")
        row = self.db.fetchone(
            "SELECT receipt,signature FROM brain_execution_challenges WHERE nonce=?",
            (nonce,),
        )
        if row is None or row["receipt"] is None:
            return None
        return {"receipt": _json_loads(row["receipt"], None), "signature": row["signature"]}

    def execution_status(self) -> dict[str, Any]:
        row = self.db.fetchone("SELECT generation,owner,acquired_at FROM brain_cognition_owner WHERE singleton=1")
        if row is None:
            raise SensoryClaimConflict("execution ownership record unavailable")
        counts = self.stats()
        return {"generation": int(row["generation"]), "held": row["owner"] is not None,
                "acquired_at": row["acquired_at"],
                "reconciliation_required": counts["processing"] + counts["failed"] > 0}

    def observe_execution(self) -> dict[str, Any]:
        """Single-statement bounded read of durable claim/ownership facts.

        Reservations have no liveness expiry: held is not proof of a running
        process. Never return owner tokens, stimulus content or failure text.
        """
        rows = self.db.fetchall(
            """SELECT o.generation, (o.owner IS NOT NULL) AS held, o.acquired_at,
                      i.id AS inbox_id, i.status, i.attempts, i.claimed_at,
                      p.sequence, p.phase, p.inbox_id AS progress_inbox_id,
                      p.cycle_id AS progress_cycle_id, p.recorded_at,
                      (julianday('now')-julianday(p.recorded_at))*86400 AS age_seconds
               FROM brain_cognition_owner o
               LEFT JOIN brain_execution_progress p ON p.generation=o.generation
                 AND p.sequence=(SELECT max(sequence) FROM brain_execution_progress
                                 WHERE generation=o.generation)
               LEFT JOIN brain_sensory_inbox i ON i.status IN ('processing','failed')
               WHERE o.singleton=1 ORDER BY i.claimed_at DESC,i.id DESC LIMIT 21"""
        )
        if not rows:
            raise SensoryClaimConflict("execution ownership record unavailable")
        first = rows[0]
        progress = None
        if first["sequence"] is not None:
            age = first["age_seconds"]
            # Negative ages (including clock rollback) cannot establish freshness.
            fresh = age is not None and 0 <= age <= PROGRESS_FRESH_SECONDS
            held = bool(first["held"])
            state = ("recent_checkpoint" if fresh else "stale_checkpoint") if held else "released"
            progress = {
                "sequence": int(first["sequence"]), "phase": first["phase"],
                "recorded_at": first["recorded_at"], "age_seconds": age,
                "state": state, "inbox_id": first["progress_inbox_id"],
                "cycle_id": first["progress_cycle_id"],
            }
        return {
            "progress": progress,
            "contract": "durable-claims-v1",
            "generation": int(first["generation"]),
            "held": bool(first["held"]),
            "acquired_at": first["acquired_at"],
            "items": [{"id": str(row["inbox_id"]), "status": row["status"],
                       "attempts": int(row["attempts"]), "claimed_at": row["claimed_at"]}
                      for row in rows[:20] if row["inbox_id"] is not None],
            "truncated": len(rows) > 20,
        }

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
        return self._enqueue(source_key=source_key, content=content, claim=claim, payload=payload)[0]

    def enqueue_idempotent(
        self, *, idempotency_key: UUID, source_key: str, content: str, claim: str,
        payload: dict[str, Any] | None = None,
    ) -> InboxItem:
        if not isinstance(idempotency_key, UUID):
            raise ValueError("idempotency key must be a UUID")
        item_id, status = self._enqueue(source_key=source_key, content=content, claim=claim,
                                        payload=payload, idempotency_key=idempotency_key)
        return InboxItem(id=item_id, source_key=source_key, content=content, claim=claim,
                         payload=dict(payload or {}), status=status)

    def _enqueue(
        self, *, source_key: str, content: str, claim: str,
        payload: dict[str, Any] | None = None, idempotency_key: UUID | None = None,
    ) -> tuple[UUID, str]:
        item_id = uuid4()
        now = self._now()
        payload = dict(payload or {})
        event = BrainEvent(
            "signal.enqueued", "sensory_inbox", item_id,
            {"source_key": source_key, "content": content, "claim": claim, "payload": payload},
        )
        values = (str(item_id), source_key, content, claim, _json_dumps(payload), now, now)
        with self._transaction() as conn:
            if idempotency_key is None:
                conn.execute(
                    """INSERT INTO brain_sensory_inbox
                       (id,source_key,content,claim,payload,status,available_at,created_at)
                       VALUES (?,?,?,?,?,'pending',?,?)""", values,
                )
            else:
                key = str(idempotency_key)
                digest = sha256(_json_dumps(event.payload).encode("utf-8")).hexdigest()
                # Start with a write, not a read-then-write upgrade. Concurrent
                # connections serialize at this conditional insert.
                inserted = conn.execute(
                    """INSERT INTO brain_sensory_inbox
                       (id,source_key,content,claim,payload,status,available_at,created_at)
                       SELECT ?,?,?,?,?,'pending',?,?
                       WHERE NOT EXISTS (SELECT 1 FROM brain_signal_idempotency WHERE idempotency_key=?)
                       RETURNING id""", (*values, key),
                ).fetchall()
                if not inserted:
                    existing = conn.execute(
                        """SELECT k.inbox_id,k.request_sha256,i.status
                           FROM brain_signal_idempotency k JOIN brain_sensory_inbox i ON i.id=k.inbox_id
                           WHERE k.idempotency_key=?""", (key,),
                    ).fetchone()
                    if existing is None:
                        raise SensoryClaimConflict("idempotency mapping has no durable inbox record")
                    if existing[1] != digest:
                        raise SignalIdempotencyConflict("signal idempotency key reused with different content")
                    return UUID(str(existing[0])), str(existing[2])
                conn.execute(
                    "INSERT INTO brain_signal_idempotency(idempotency_key,inbox_id,request_sha256) VALUES (?,?,?)",
                    (key, str(item_id), digest),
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
        return item_id, "pending"

    def claim_next(self, reservation: tuple[str, int] | None = None) -> dict[str, Any] | None:
        now = self._now()
        with self._transaction() as conn:
            self._guard_transition(conn, reservation)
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

    @staticmethod
    def _revision(conn) -> int:
        # Ingress may continue while thinking; other canonical events invalidate
        # the staged input. Permanent counts survive archive compaction.
        return int(conn.execute(
            "SELECT coalesce(sum(event_count),0) FROM brain_event_type_counts WHERE event_type!='signal.enqueued'"
        ).fetchone()[0])

    @staticmethod
    def _fence(conn, reservation: tuple[str, int]) -> None:
        rows = conn.execute(
            """UPDATE brain_cognition_owner SET generation=generation
               WHERE singleton=1 AND owner=? AND generation=? RETURNING generation""",
            reservation,
        ).fetchall()
        if len(rows) != 1:
            raise SensoryClaimConflict("stale cognitive execution owner")

    @classmethod
    def _guard_transition(cls, conn, reservation: tuple[str, int] | None) -> None:
        if reservation is not None:
            cls._fence(conn, reservation)
            return
        # Legacy queue callers are only allowed when no fenced owner exists.
        # A conditional write serializes this check with owner acquisition.
        rows = conn.execute(
            """UPDATE brain_cognition_owner SET generation=generation
               WHERE singleton=1 AND owner IS NULL RETURNING generation"""
        ).fetchall()
        if len(rows) != 1:
            raise SensoryClaimConflict("queue transition requires the active execution owner")

    def bootstrap_foundations(self, reservation: tuple[str, int] | None = None) -> int:
        """Commit only the fixed foundational policy seeds, never caller beliefs.

        Historical seed events remain authoritative for their original identity.
        Missing legacy projections are not silently repaired. New seeds have
        deterministic identities and atomic event, projection and counter writes.
        """
        with self._transaction() as conn:
            self._guard_transition(conn, reservation)
            if conn.execute(
                "SELECT 1 FROM brain_sensory_inbox WHERE status IN ('processing','failed') LIMIT 1"
            ).fetchone() is not None:
                raise SensoryClaimConflict("foundational bootstrap requires reconciled queue")
            history = TursoEventStore(self.db).read_all()
            beliefs = default_projection_engine().replay(history)["beliefs"]
            existing_statements = {
                str(value.get("statement") or "").strip() for value in beliefs.values()
            }
            historical_seeds = {
                str(event.payload.get("statement") or "").strip()
                for event in history if event.event_type == "belief.seeded"
            }
            projection_rows = _rows(conn.execute("SELECT id,statement FROM beliefs"))
            persisted_statements = {row["statement"].strip() for row in projection_rows}
            inserted = 0
            for belief in seed_foundational_beliefs():
                statement = belief.statement.strip()
                if statement in existing_statements or statement in historical_seeds:
                    continue
                if statement in persisted_statements:
                    raise SensoryClaimConflict("foundational belief projection requires reconciliation")
                identity = uuid5(NAMESPACE_URL, "brain:foundational-policy:v1:" + statement)
                event_id = uuid5(NAMESPACE_URL, "brain:foundational-policy-event:v1:" + str(identity))
                if (identity in beliefs or any(row["id"] == str(identity) for row in projection_rows)
                        or any(event.aggregate_id == identity for event in history)):
                    raise SensoryClaimConflict("foundational identity requires reconciliation")
                event = BrainEvent("belief.seeded", "belief", identity, {
                    "statement": statement, "confidence": belief.confidence,
                    "state": str(belief.state), "unknowns": list(belief.unknowns),
                    "version": 1, "source": "endogenous_bootstrap",
                    "epistemic_kind": "configured_foundational_policy",
                    "independent_evidence_eligible": False,
                    "policy_contract": "brain-foundational-policy-v1",
                }, id=event_id)
                conn.execute(
                    """INSERT INTO beliefs(id,statement,confidence,state,unknowns,version,updated_at)
                       VALUES (?,?,?,?,?,1,?)""",
                    (str(identity), statement, belief.confidence, str(belief.state),
                     _json_dumps(belief.unknowns), _iso(event.occurred_at)),
                )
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
                inserted += 1
            return inserted

    def stage_cycle(self, reservation: tuple[str, int]) -> StagedCycleEvents:
        # Short database snapshot, not the computation transaction.
        with self._transaction() as conn:
            self._fence(conn, reservation)
            history = TursoEventStore(self.db).read_all()
            revision = self._revision(conn)
            rows = _rows(conn.execute("SELECT * FROM beliefs"))
        return StagedCycleEvents(history, revision, {row["id"]: row for row in rows})

    def commit_staged_cycle(self, reservation: tuple[str, int], item: dict[str, Any],
                            result: Any, staged: StagedCycleEvents, *,
                            prediction_service=None) -> None:
        """Commit core cognitive events, identities, counts and journal together.

        No external computation here. A mismatched owner, history revision,
        claim, or event identity rolls back the entire bundle. A commit failure
        may be ambiguous to the client; retain ownership for reconciliation.
        """
        item_id, attempt = str(item["id"]), int(item["attempts"])
        if any(event.event_type not in CORE_CYCLE_EVENT_TYPES for event in staged.events):
            raise SensoryClaimConflict("event type outside authorized core cognitive bundle")
        for event in staged.events:
            if event.correlation_id != result.cycle_id:
                raise SensoryClaimConflict("core event correlation mismatch")
            if event.event_type in CORE_OBSERVATION_EVENTS:
                expected = ("observation", result.observation_id)
            elif event.event_type in CORE_BELIEF_EVENTS:
                expected = ("belief", result.belief_id)
            elif event.event_type in CORE_CYCLE_AGGREGATE_EVENTS:
                expected = ("cognitive_cycle", result.cycle_id)
            elif event.event_type == "evidence.created":
                expected = ("evidence", result.evidence_id)
            elif event.event_type == "cognitive_task.selected":
                if event.aggregate_type != "cognitive_task" or event.aggregate_id not in result.task_ids:
                    raise SensoryClaimConflict("core task aggregate mismatch")
                continue
            elif event.event_type == "memory.working_evicted":
                if event.aggregate_type != "working_memory" or event.payload.get("slot_id") != str(event.aggregate_id):
                    raise SensoryClaimConflict("core eviction aggregate mismatch")
                continue
            else:
                if event.aggregate_type != "capital_ledger":
                    raise SensoryClaimConflict("core capital aggregate mismatch")
                continue
            if (event.aggregate_type, event.aggregate_id) != expected:
                raise SensoryClaimConflict("core event aggregate mismatch")
        created = [e for e in staged.events if e.event_type == "belief.created"]
        tasks = [e.aggregate_id for e in staged.events if e.event_type == "cognitive_task.selected"]
        if len(created) > 1 or tasks != list(result.task_ids):
            raise SensoryClaimConflict("core event cardinality mismatch")
        ids = [event.id for event in staged.events]
        observations = [e for e in staged.events if e.event_type == "observation.received"]
        completions = [e for e in staged.events if e.event_type == "cycle.completed"]
        evidence = [e for e in staged.events if e.event_type == "evidence.created"]
        beliefs = [e for e in staged.events if e.event_type == "belief.updated"]
        if (len(ids) != len(set(ids)) or ids != list(result.event_ids)
                or len(observations) != 1 or len(completions) != 1
                or len(evidence) != 1 or len(beliefs) != 1
                or observations[0].aggregate_id != result.observation_id
                or evidence[0].aggregate_id != result.evidence_id
                or beliefs[0].aggregate_id != result.belief_id
                or completions[0].payload.get("observation_id") != str(result.observation_id)
                or completions[0].payload.get("evidence_id") != str(result.evidence_id)
                or completions[0].payload.get("belief_id") != str(result.belief_id)
                or evidence[0].payload.get("observation_id") != str(result.observation_id)
                or beliefs[0].payload.get("evidence_id") != str(result.evidence_id)
                or completions[0].aggregate_id != result.cycle_id
                or any(e.correlation_id != result.cycle_id for e in observations + completions + evidence + beliefs)
                or observations[0].payload.get("metadata", {}).get("inbox_id") != item_id
                or observations[0].payload.get("metadata", {}).get("claim_attempt") != attempt):
            raise SensoryClaimConflict("invalid staged cognitive bundle")
        # Derive prior state from the same immutable history used to think.
        # Existing divergent projections are not silently replaced.
        prior = default_projection_engine().replay(staged.history)["beliefs"].get(result.belief_id)
        current = beliefs[0].payload
        record = evidence[0].payload
        snapshot = staged.belief_rows.get(str(result.belief_id))
        expected_version = int(prior.get("version", 1)) + 1 if prior else 2
        if current["version"] != expected_version:
            raise SensoryClaimConflict("invalid belief version transition")
        if snapshot is not None:
            if prior is None or any(snapshot[key] != prior.get(key, 1 if key == "version" else None)
                                    for key in ("statement", "confidence", "state", "version")):
                raise SensoryClaimConflict("belief projection diverges from canonical history")
        now = self._now()
        committed_result = result
        with self._transaction() as conn:
            self._fence(conn, reservation)
            actual = _rows(conn.execute("SELECT * FROM beliefs WHERE id=?", (str(result.belief_id),)))
            if (actual[0] if actual else None) != snapshot:
                raise SensoryClaimConflict("belief projection changed during computation")
            if self._revision(conn) != staged.revision:
                raise SensoryClaimConflict("canonical history changed during computation")
            changed = conn.execute(
                """UPDATE brain_sensory_inbox SET status='completed',completed_at=?,last_error=NULL
                   WHERE id=? AND attempts=? AND status='processing' RETURNING id""",
                (now, item_id, attempt),
            ).fetchall()
            if len(changed) != 1:
                raise SensoryClaimConflict("completion requires the active processing claim")
            commit_events = list(staged.events)
            if prediction_service is not None:
                # Same-database deterministic work belongs in the core atomic
                # transaction, not a best-effort post-commit callback.
                from ..endogenous import ENDOGENOUS_SOURCE_KEY
                from ..prediction import Prediction
                from .turso_learning_store import TursoPredictionStore

                predictions = prediction_service.predictions
                ledger = prediction_service.event_store
                if (not isinstance(predictions, TursoPredictionStore) or predictions.db is not self.db
                        or not isinstance(ledger, TursoEventStore) or ledger.db is not self.db):
                    raise SensoryClaimConflict("cycle forecast requires shared durable stores")
                if result.prediction_ids or completions[0].payload.get("prediction_ids"):
                    raise SensoryClaimConflict("staged core must not preallocate predictions")
                accepted = _rows(conn.execute(
                    "SELECT claim,source_key FROM brain_sensory_inbox WHERE id=?", (item_id,)))
                if len(accepted) != 1 or accepted[0]["claim"] != item["claim"] or accepted[0]["source_key"] != item["source_key"]:
                    raise SensoryClaimConflict("cycle forecast claim mismatch")
                statement = accepted[0]["claim"].strip() or "next observation supports current focus"
                identity = uuid5(NAMESPACE_URL, f"brain:cycle-forecast:v1:{result.cycle_id}")
                prediction = Prediction(
                    statement=f"Endogenous forecast: observation will support [{statement}]",
                    expected_value=.55, confidence=.45, horizon=timedelta(hours=24),
                    belief_id=result.belief_id, source_keys=[ENDOGENOUS_SOURCE_KEY],
                    id=identity, created_at=completions[0].occurred_at,
                    metadata={"endogenous": True, "claim": statement[:200],
                              "cycle_id": str(result.cycle_id),
                              "source_key": accepted[0]["source_key"],
                              "forecast_contract": "brain:cycle-forecast:v1"},
                )
                forecast = predictions._insert_cycle_forecast(conn, prediction)
                committed_result = replace(result, prediction_ids=[prediction.id],
                                           event_ids=[*result.event_ids, forecast.id])
                completion = completions[0]
                commit_events = [
                    replace(event, payload={**event.payload, "prediction_ids": [str(prediction.id)]})
                    if event.id == completion.id else event for event in commit_events
                ]
            for event in commit_events:
                # No silent duplicate acceptance, including archived identities.
                conn.execute("INSERT INTO brain_event_ids(id,occurred_at) VALUES (?,?)",
                             (str(event.id), _iso(event.occurred_at)))
                conn.execute(
                    """INSERT INTO brain_events
                       (id,event_type,aggregate_type,aggregate_id,causation_id,correlation_id,payload,occurred_at)
                       VALUES (?,?,?,?,?,?,?,?)""", TursoEventStore._event_values(event))
                conn.execute(
                    """INSERT INTO brain_event_type_counts(event_type,event_count) VALUES (?,1)
                       ON CONFLICT(event_type) DO UPDATE SET event_count=event_count+1""", (event.event_type,))
            # Materialize the new evidence and its eligible relationship.
            # Historical missing projections are not silently reconstructed.
            eligible = record.get("independent_evidence_eligible") is True
            if eligible != (current.get("independent_evidence_eligible") is True):
                raise SensoryClaimConflict("inconsistent evidence eligibility")
            metadata = {"source_id": record["source_id"], "cycle_id": str(result.cycle_id),
                        "evidence_origin_id": record.get("evidence_origin_id"),
                        "endogenous": not eligible, "epistemic_kind": record.get("epistemic_kind")}
            conn.execute(
                """INSERT INTO evidence(id,observation_id,claim,reliability,stance,created_at,metadata)
                   VALUES (?,?,?,?,?,?,?)""",
                (str(result.evidence_id), str(result.observation_id), record["claim"], record["reliability"],
                 ("supports" if record["supports"] else "contradicts") if eligible else "neutral",
                 _iso(evidence[0].occurred_at), _json_dumps(metadata)))
            unknowns = snapshot["unknowns"] if snapshot else _json_dumps((prior or {}).get("unknowns", []))
            conn.execute(
                """INSERT INTO beliefs(id,statement,confidence,state,unknowns,version,updated_at)
                   VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
                   statement=excluded.statement,confidence=excluded.confidence,state=excluded.state,
                   version=excluded.version,updated_at=excluded.updated_at""",
                (str(result.belief_id), current["statement"], current["confidence"], current["state"],
                 unknowns, current["version"], _iso(beliefs[0].occurred_at)))
            if eligible:
                conn.execute(
                    "INSERT INTO belief_evidence(belief_id,evidence_id,relation) VALUES (?,?,?)",
                    (str(result.belief_id), str(result.evidence_id),
                     "supports" if record["supports"] else "contradicts"))
            conn.execute(
                """INSERT INTO brain_cognitive_cycle_journal
                   (inbox_id,cycle_id,claim_attempt,result,completed_at) VALUES (?,?,?,?,?)""",
                (item_id, str(result.cycle_id), attempt, _json_dumps(committed_result), now))
        # Publish cache/response only after all durable effects commit.
        result.prediction_ids = committed_result.prediction_ids
        result.event_ids = committed_result.event_ids

    def complete_cycle(self, item: dict[str, Any], result: Any) -> None:
        # Legacy completion cannot bypass the staged bundle of a fenced owner.
        now = self._now()
        item_id, attempt = str(item["id"]), int(item["attempts"])
        with self._transaction() as conn:
            self._guard_transition(conn, None)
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

    def fail_claim(self, item: dict[str, Any], error: str,
                   reservation: tuple[str, int] | None = None) -> None:
        # The cycle may have appended events before failing. Retain the item
        # and refuse implicit reprocessing until event reconciliation exists.
        with self._transaction() as conn:
            self._guard_transition(conn, reservation)
            conn.execute(
                """UPDATE brain_sensory_inbox SET status='failed',completed_at=?,last_error=?
                   WHERE id=? AND attempts=? AND status='processing'""",
                (self._now(), error[:4000], str(item["id"]), int(item["attempts"])),
            )

    def keyed_receipt(self, key: UUID) -> dict[str, str] | None:
        # Exact-key lookup, no stimulus contents and no cognitive mutation.
        row = self.db.fetchone(
            """SELECT k.inbox_id,i.status FROM brain_signal_idempotency k
               LEFT JOIN brain_sensory_inbox i ON i.id=k.inbox_id
               WHERE k.idempotency_key=?""", (str(key),),
        )
        if row is None:
            return None
        if row["status"] not in {"pending", "processing", "completed", "failed"}:
            raise SensoryClaimConflict("invalid durable receipt mapping")
        return {"id": str(row["inbox_id"]), "status": str(row["status"])}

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
