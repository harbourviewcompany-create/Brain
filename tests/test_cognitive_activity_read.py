from types import SimpleNamespace
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient

from apps.api.cockpit_read_routes import register_cockpit_read_routes
from brain.events import BrainEvent


def client(store):
    app = FastAPI()
    register_cockpit_read_routes(app, api_module=SimpleNamespace(runtime=SimpleNamespace(store=store)))
    return TestClient(app)


def test_activity_uses_bounded_reader_and_excludes_payload():
    event = BrainEvent("observation.received", "observation", uuid4(),
                       {"content": "private", "metadata": {"secret": "private"}}, correlation_id=uuid4())
    def recent(*, event_types, limit):
        assert "observation.received" in event_types
        assert limit == 51
        return [event]
    response = client(SimpleNamespace(read_recent=recent)).get("/cognitive-activity")
    assert response.status_code == 200
    result = response.json()
    assert result["contract"] == "recorded-cognition-v1"
    assert result["items"][0]["correlation_id"] == str(event.correlation_id)
    assert result["items"][0]["id"] == str(event.id)
    assert "private" not in response.text
    assert "payload" not in result["items"][0]


def test_activity_has_no_full_scan_fallback():
    def full_scan():
        raise AssertionError("must not scan")
    assert client(SimpleNamespace(read_all=full_scan)).get("/cognitive-activity").status_code == 503


def test_activity_reader_failure_is_unavailable():
    def recent(**kwargs):
        raise RuntimeError("private database error")
    response = client(SimpleNamespace(read_recent=recent)).get("/cognitive-activity")
    assert response.status_code == 503
    assert "private database error" not in response.text
