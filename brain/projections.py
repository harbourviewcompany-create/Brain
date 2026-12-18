from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any
from uuid import UUID

from .events import BrainEvent

Projector = Callable[[BrainEvent, dict], None]


@dataclass
class ProjectionEngine:
    """Rebuilds disposable current state from immutable cognitive history.

    Supports full replay and incremental apply for checkpointed projections.
    """

    projectors: dict[str, Projector] = field(default_factory=dict)

    def register(self, event_type: str, projector: Projector) -> None:
        self.projectors[event_type] = projector

    def empty_state(self) -> dict[str, Any]:
        return {
            "beliefs": {},
            "edges": {},
            "predictions": {},
            "working_memory": [],
            "attributions": [],
            "event_count": 0,
            "last_event_id": None,
            "last_occurred_at": None,
        }

    def apply(self, event: BrainEvent, state: dict[str, Any]) -> dict[str, Any]:
        projector = self.projectors.get(event.event_type)
        if projector:
            projector(event, state)
        state["event_count"] = int(state.get("event_count", 0)) + 1
        state["last_event_id"] = event.id
        state["last_occurred_at"] = event.occurred_at
        return state

    def replay(self, events: list[BrainEvent], *, state: dict[str, Any] | None = None) -> dict[str, Any]:
        current = state if state is not None else self.empty_state()
        for event in sorted(events, key=lambda e: (e.occurred_at, str(e.id))):
            self.apply(event, current)
        return current

    def apply_many(self, events: list[BrainEvent], state: dict[str, Any]) -> dict[str, Any]:
        ordered = sorted(events, key=lambda e: (e.occurred_at, str(e.id)))
        for event in ordered:
            self.apply(event, state)
        return state


def default_projection_engine() -> ProjectionEngine:
    engine = ProjectionEngine()

    def belief_created(event: BrainEvent, state: dict) -> None:
        state["beliefs"][event.aggregate_id] = dict(event.payload)

    def belief_updated(event: BrainEvent, state: dict) -> None:
        belief = state["beliefs"].setdefault(event.aggregate_id, {})
        belief.update(event.payload)
        # Only explicitly eligible core-cycle evidence is attached here.
        # Historical events without this flag are not inferred as verified.
        if event.payload.get("independent_evidence_eligible") is True and event.payload.get("evidence_id"):
            key = "supporting_evidence" if event.payload.get("supports") is True else "contradicting_evidence"
            links = belief.setdefault(key, [])
            identity = str(event.payload["evidence_id"])
            if identity not in {str(x) for x in links}:
                # Legacy runtime-created events may contain a set.
                belief[key] = [*links, identity]

    def working_stored(event: BrainEvent, state: dict) -> None:
        slots = state.setdefault("working_memory", [])
        slots.append({
            "id": str(event.aggregate_id),
            "content": event.payload.get("content"),
            "salience": event.payload.get("salience"),
            "source_event_id": event.payload.get("source_event_id"),
        })
        capacity = int(event.payload.get("capacity", 7))
        if len(slots) > capacity:
            del slots[0 : len(slots) - capacity]

    def working_evicted(event: BrainEvent, state: dict) -> None:
        slots = state.setdefault("working_memory", [])
        evicted_id = str(event.payload.get("slot_id", event.aggregate_id))
        state["working_memory"] = [s for s in slots if str(s.get("id")) != evicted_id]

    def edge_rewired(event: BrainEvent, state: dict) -> None:
        edges = state.setdefault("edges", {})
        if str(event.aggregate_id) in state.get("graph_edge_versions", {}):
            return
        edge = edges.setdefault(str(event.aggregate_id), {})
        edge.update(event.payload.get("current") or {})
        edge["operation"] = event.payload.get("operation")
        edge["reason"] = event.payload.get("reason")

    def graph_revision_is_new(event: BrainEvent, state: dict) -> bool:
        identity = str(event.aggregate_id)
        versions = state.setdefault("graph_edge_versions", {})
        number = event.payload.get("revision_number")
        if number is None:
            return identity not in versions
        if number <= versions.get(identity, 0):
            return False
        versions[identity] = number
        return True

    def graph_edge_asserted(event: BrainEvent, state: dict) -> None:
        # Full state for the versioned assertion contract. Older rewire
        # formats remain partial projections; no inferred historical truth.
        latest = graph_revision_is_new(event, state)
        if latest:
            state.setdefault("edges", {})[str(event.aggregate_id)] = dict(event.payload["current"])
        for node in event.payload["nodes"]:
            snapshot = {key: value for key, value in node.items() if key != "created"}
            nodes = state.setdefault("graph_nodes", {})
            if latest:
                nodes[node["id"]] = snapshot
            else:
                nodes.setdefault(node["id"], snapshot)

    def graph_node_asserted(event: BrainEvent, state: dict) -> None:
        state.setdefault("graph_nodes", {})[str(event.aggregate_id)] = dict(event.payload["current"])

    def graph_edge_learned(event: BrainEvent, state: dict) -> None:
        if not graph_revision_is_new(event, state):
            return
        edges = state.setdefault("edges", {})
        identity = str(event.aggregate_id)
        current = event.payload["current"]
        if current is None:
            edges.pop(identity, None)
            state.setdefault("pruned_graph_edges", {})[identity] = dict(event.payload)
        else:
            edges[identity] = dict(current)

    def prediction_created(event: BrainEvent, state: dict) -> None:
        state.setdefault("predictions", {})[str(event.aggregate_id)] = dict(event.payload)

    def prediction_resolved(event: BrainEvent, state: dict) -> None:
        pred = state.setdefault("predictions", {}).setdefault(str(event.aggregate_id), {})
        pred.update(event.payload)

    def attribution_recorded(event: BrainEvent, state: dict) -> None:
        state.setdefault("attributions", []).append(dict(event.payload))

    engine.register("belief.created", belief_created)
    engine.register("belief.seeded", belief_created)
    engine.register("belief.updated", belief_updated)
    engine.register("memory.working_stored", working_stored)
    engine.register("memory.working_evicted", working_evicted)
    engine.register("graph.edge_rewired", edge_rewired)
    engine.register("graph.edge_asserted.v1", graph_edge_asserted)
    engine.register("graph.node_asserted.v1", graph_node_asserted)
    engine.register("graph.edge_learned.v1", graph_edge_learned)
    engine.register("prediction.created", prediction_created)
    engine.register("prediction.resolved", prediction_resolved)
    engine.register("learning.attribution_recorded", attribution_recorded)
    return engine


def incremental_checkpoint(
    engine: ProjectionEngine,
    event_store: Any,
    checkpoint_store: Any,
    *,
    projection_name: str = "brain.current",
) -> dict[str, Any]:
    """Load last checkpoint, apply only events after it, save updated state."""
    prior = None
    if hasattr(checkpoint_store, "get"):
        prior = checkpoint_store.get(projection_name)

    if prior and prior.get("state") is not None and prior.get("last_event_id"):
        state = dict(prior["state"])
        base = engine.empty_state()
        for key, value in base.items():
            state.setdefault(key, value if not isinstance(value, (dict, list)) else type(value)())

        last_id = prior["last_event_id"]
        if isinstance(last_id, str):
            last_id = UUID(last_id)

        last_occurred = state.get("last_occurred_at")
        if last_occurred is not None and hasattr(event_store, "read_after"):
            new_events = event_store.read_after(last_occurred, last_id)
        else:
            all_events = event_store.read_all()
            seen = False
            new_events = []
            for event in all_events:
                if seen:
                    new_events.append(event)
                elif event.id == last_id:
                    seen = True
        engine.apply_many(new_events, state)
    else:
        events = event_store.read_all()
        state = engine.replay(events)

    checkpoint_store.save(
        projection_name,
        last_event_id=state.get("last_event_id"),
        event_count=int(state.get("event_count", 0)),
        state=state,
    )
    return state
