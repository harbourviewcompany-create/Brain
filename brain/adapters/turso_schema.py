from __future__ import annotations

TURSO_SCHEMA = """
CREATE TABLE IF NOT EXISTS brain_events (
    id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    aggregate_type TEXT NOT NULL,
    aggregate_id TEXT NOT NULL,
    causation_id TEXT,
    correlation_id TEXT,
    payload TEXT NOT NULL,
    occurred_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS brain_events_type_idx
    ON brain_events(event_type, occurred_at, id);
CREATE INDEX IF NOT EXISTS brain_events_cursor_idx
    ON brain_events(occurred_at, id);

-- Permanent identity index. IDs remain here after physical event compaction so
-- INSERT OR IGNORE keeps the canonical ledger idempotent across hot + archive.
CREATE TABLE IF NOT EXISTS brain_event_ids (
    id TEXT PRIMARY KEY,
    occurred_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS brain_event_type_counts (
    event_type TEXT PRIMARY KEY,
    event_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS brain_event_segments (
    segment_id TEXT PRIMARY KEY,
    first_occurred_at TEXT NOT NULL,
    first_event_id TEXT NOT NULL,
    last_occurred_at TEXT NOT NULL,
    last_event_id TEXT NOT NULL,
    event_count INTEGER NOT NULL,
    event_types TEXT NOT NULL,
    compression TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    payload BLOB NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS brain_event_segments_cursor_idx
    ON brain_event_segments(last_occurred_at, last_event_id);

CREATE TABLE IF NOT EXISTS projection_checkpoints (
    projection_name TEXT PRIMARY KEY,
    last_event_id TEXT,
    event_count INTEGER NOT NULL,
    state TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS brain_telemetry (
    id TEXT PRIMARY KEY,
    telemetry_type TEXT NOT NULL,
    payload TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS brain_telemetry_expiry_idx ON brain_telemetry(expires_at);

CREATE TABLE IF NOT EXISTS beliefs (
    id TEXT PRIMARY KEY,
    statement TEXT NOT NULL,
    confidence REAL NOT NULL,
    state TEXT NOT NULL,
    unknowns TEXT NOT NULL DEFAULT '[]',
    version INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS evidence (
    id TEXT PRIMARY KEY,
    observation_id TEXT,
    claim TEXT NOT NULL,
    reliability REAL NOT NULL,
    stance TEXT NOT NULL DEFAULT 'neutral',
    created_at TEXT NOT NULL,
    metadata TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS belief_evidence (
    belief_id TEXT NOT NULL,
    evidence_id TEXT NOT NULL,
    relation TEXT NOT NULL,
    PRIMARY KEY (belief_id, evidence_id)
);
CREATE TABLE IF NOT EXISTS graph_nodes (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    node_key TEXT NOT NULL,
    properties TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS graph_edges (
    id TEXT PRIMARY KEY,
    source_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    relation TEXT NOT NULL,
    weight REAL NOT NULL,
    confidence REAL NOT NULL,
    evidence_ids TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL
);
-- Permanent relationship identity and commit-order head. A null state is a
-- tombstone, never permission to reuse an identifier.
CREATE TABLE IF NOT EXISTS brain_graph_edge_identity (
    edge_id TEXT PRIMARY KEY,
    revision_number INTEGER NOT NULL CHECK(revision_number > 0),
    event_id TEXT NOT NULL UNIQUE REFERENCES brain_event_ids(id),
    state TEXT NOT NULL,
    revision TEXT NOT NULL
);
-- Permanent graph assertion receipt; independent of mutable edge projections.
CREATE TABLE IF NOT EXISTS brain_graph_operations (
    operation_id TEXT PRIMARY KEY,
    request_sha256 TEXT NOT NULL,
    event_id TEXT NOT NULL UNIQUE REFERENCES brain_event_ids(id),
    result TEXT NOT NULL,
    committed_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS rewire_events (
    id TEXT PRIMARY KEY,
    operation TEXT NOT NULL,
    target_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    previous TEXT NOT NULL DEFAULT '{}',
    current TEXT NOT NULL DEFAULT '{}',
    evidence_ids TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS predictions (
    id TEXT PRIMARY KEY,
    statement TEXT NOT NULL,
    expected_value REAL NOT NULL,
    confidence REAL NOT NULL,
    horizon_seconds INTEGER NOT NULL,
    belief_id TEXT,
    action_id TEXT,
    edge_ids TEXT NOT NULL DEFAULT '[]',
    source_keys TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    resolve_by TEXT,
    resolved_at TEXT,
    metadata TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS attribution_records (
    id TEXT PRIMARY KEY,
    outcome_id TEXT NOT NULL,
    prediction_id TEXT,
    edge_ids TEXT NOT NULL DEFAULT '[]',
    source_keys TEXT NOT NULL DEFAULT '[]',
    reward_score REAL NOT NULL,
    prediction_error REAL NOT NULL,
    edge_deltas TEXT NOT NULL DEFAULT '{}',
    source_deltas TEXT NOT NULL DEFAULT '{}',
    rationale TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
);
-- Permanent learning operation receipt; never delete to permit key reuse.
CREATE TABLE IF NOT EXISTS brain_learning_receipts (
    outcome_id TEXT PRIMARY KEY,
    request_sha256 TEXT NOT NULL,
    result TEXT NOT NULL,
    event_ids TEXT NOT NULL,
    committed_at TEXT NOT NULL
);
-- Durable deferred operations. Only outcome learning is supported initially.
-- Completion is committed in the same transaction as its learning receipt.
CREATE TABLE IF NOT EXISTS brain_deferred_operations (
    operation_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind='outcome_learning.v1'),
    outcome_id TEXT NOT NULL UNIQUE,
    request_sha256 TEXT NOT NULL,
    request_payload TEXT NOT NULL,
    topology TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','completed')),
    accepted_at TEXT NOT NULL,
    completed_at TEXT,
    CHECK((state='pending' AND completed_at IS NULL) OR
          (state='completed' AND completed_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS brain_deferred_operations_pending
    ON brain_deferred_operations(state,accepted_at,operation_id);

-- Additive retry control; never rewrite accepted requests or learning receipts.
CREATE TABLE IF NOT EXISTS brain_deferred_retry_control (
    operation_id TEXT PRIMARY KEY REFERENCES brain_deferred_operations(operation_id),
    failures INTEGER NOT NULL CHECK(failures BETWEEN 1 AND 3),
    state TEXT NOT NULL CHECK(state IN ('waiting','blocked')),
    retry_after TEXT,
    reason TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK((state='waiting' AND retry_after IS NOT NULL) OR
          (state='blocked' AND retry_after IS NULL))
);

-- Append-only adaptation journal ordered by serialized learning commits.
CREATE TABLE IF NOT EXISTS brain_learning_adaptation (
    sequence INTEGER PRIMARY KEY CHECK(sequence > 0),
    outcome_id TEXT NOT NULL UNIQUE REFERENCES brain_learning_receipts(outcome_id),
    configuration TEXT NOT NULL,
    prediction_error REAL CHECK(prediction_error IS NULL OR prediction_error >= 0),
    effective_rate REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS sources (
    id TEXT PRIMARY KEY,
    key TEXT UNIQUE,
    authority_score REAL NOT NULL DEFAULT 0.5,
    historical_utility REAL NOT NULL DEFAULT 0.5
);

-- BR-W04: canonical ingress queue and completed-cycle journal.
-- A processing claim is never automatically reclaimed: cognitive writes are
-- not yet a single transaction. Ambiguous work is retained for reconciliation.
CREATE TABLE IF NOT EXISTS brain_sensory_inbox (
    id TEXT PRIMARY KEY,
    source_key TEXT NOT NULL,
    content TEXT NOT NULL,
    claim TEXT NOT NULL,
    payload TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending','processing','completed','failed')),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
    available_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    claimed_at TEXT,
    completed_at TEXT,
    last_error TEXT
);
CREATE INDEX IF NOT EXISTS brain_sensory_inbox_pending_idx
    ON brain_sensory_inbox(status, available_at, created_at, id);
-- Permanent ingress identity mapping; no deletion or key reuse.
CREATE TABLE IF NOT EXISTS brain_signal_idempotency (
    idempotency_key TEXT PRIMARY KEY,
    inbox_id TEXT NOT NULL UNIQUE REFERENCES brain_sensory_inbox(id),
    request_sha256 TEXT NOT NULL
);
-- Exclusive bounded heartbeat ownership. No expiry-based takeover while
-- cognitive writes and terminal state are not one atomic transaction.
CREATE TABLE IF NOT EXISTS brain_cognition_owner (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    generation INTEGER NOT NULL DEFAULT 0,
    owner TEXT,
    acquired_at TEXT
);
INSERT OR IGNORE INTO brain_cognition_owner(singleton,generation) VALUES (1,0);

-- Operational checkpoints are subordinate to the fenced owner, not cognitive
-- evidence or a second writer authority. No historical activity is backfilled.
CREATE TABLE IF NOT EXISTS brain_execution_progress (
    generation INTEGER NOT NULL CHECK(generation > 0),
    sequence INTEGER NOT NULL CHECK(sequence > 0),
    phase TEXT NOT NULL,
    inbox_id TEXT REFERENCES brain_sensory_inbox(id),
    cycle_id TEXT,
    recorded_at TEXT NOT NULL,
    PRIMARY KEY(generation,sequence)
);

-- One independently issued challenge per execution generation. Responses
-- are written only by the fenced progress path, never by read endpoints.
CREATE TABLE IF NOT EXISTS brain_execution_challenges (
    generation INTEGER PRIMARY KEY CHECK(generation > 0),
    nonce TEXT NOT NULL UNIQUE,
    minimum_sequence INTEGER NOT NULL CHECK(minimum_sequence >= 0),
    issued_at TEXT NOT NULL,
    receipt TEXT,
    signature TEXT,
    CHECK((receipt IS NULL) = (signature IS NULL))
);

CREATE TABLE IF NOT EXISTS brain_cognitive_cycle_journal (
    inbox_id TEXT PRIMARY KEY REFERENCES brain_sensory_inbox(id),
    cycle_id TEXT NOT NULL UNIQUE,
    claim_attempt INTEGER NOT NULL,
    result TEXT NOT NULL,
    completed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS money_lanes (
    lane_key TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    opportunity_class TEXT NOT NULL,
    packaged_offer TEXT NOT NULL,
    buyer_type TEXT NOT NULL,
    seller_or_target_type TEXT NOT NULL,
    first_48_hour_action TEXT NOT NULL,
    price_low REAL NOT NULL,
    price_high REAL NOT NULL,
    repeatability REAL NOT NULL,
    fulfillment_difficulty REAL NOT NULL,
    time_to_cash_days REAL NOT NULL,
    automation_readiness TEXT NOT NULL,
    legal_access_risk REAL NOT NULL,
    priority_score REAL NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS revenue_source_scores (
    source_id TEXT PRIMARY KEY,
    score REAL NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS revenue_execution_actions (
    id TEXT PRIMARY KEY,
    opportunity_id TEXT NOT NULL,
    offer_id TEXT NOT NULL,
    lane_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    action_type TEXT NOT NULL,
    target_contact TEXT NOT NULL,
    proposal TEXT NOT NULL,
    evidence_refs TEXT NOT NULL DEFAULT '[]',
    approval_required INTEGER NOT NULL,
    state TEXT NOT NULL,
    approved_by TEXT,
    manual_proof_ref TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS revenue_followups (
    id TEXT PRIMARY KEY,
    action_id TEXT NOT NULL,
    due_at TEXT NOT NULL,
    script TEXT NOT NULL,
    state TEXT NOT NULL,
    completed_at TEXT
);
CREATE TABLE IF NOT EXISTS revenue_outcome_ledger (
    id TEXT PRIMARY KEY,
    action_id TEXT NOT NULL,
    lane_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    outcome_type TEXT NOT NULL,
    revenue REAL NOT NULL,
    reply INTEGER NOT NULL,
    meeting_booked INTEGER NOT NULL,
    paid_conversion INTEGER NOT NULL,
    legal_risk REAL NOT NULL,
    operator_hours REAL NOT NULL,
    lesson TEXT NOT NULL,
    created_at TEXT NOT NULL
);
"""
