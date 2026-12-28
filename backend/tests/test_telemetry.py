"""Request ids, JSON logs, metrics, liveness and readiness (PROJECT_PLAN.md §25.1)."""

import json
import logging

from pydantic import SecretStr

from app.config import get_settings
from app.telemetry import JsonFormatter, request_id
from tests.test_api import SMALL


def test_every_response_carries_a_request_id(client, auth):
    r = client.get("/v1/live")
    assert r.status_code == 200 and len(r.headers["x-request-id"]) == 32
    mine = client.get("/v1/live", headers={"X-Request-ID": "trace-from-the-panel-01"})
    assert mine.headers["x-request-id"] == "trace-from-the-panel-01"  # a sane incoming id is kept end to end
    junk = client.get("/v1/live", headers={"X-Request-ID": 'x"><script>'})
    assert junk.headers["x-request-id"] != 'x"><script>'  # anything else is replaced, never echoed


def test_metrics_use_route_templates_not_raw_paths(client, auth):
    pid = client.post("/v1/pages/ingest", json=SMALL, headers=auth).json()["page_id"]
    client.delete(f"/v1/pages/{pid}", headers=auth)
    text = client.get("/metrics").text
    assert 'route="/v1/pages/{page_id}"' in text and pid not in text  # page ids would explode the label count
    assert "askthepage_http_request_duration_seconds_bucket" in text


def test_metrics_are_protected_on_a_hosted_backend(client, monkeypatch):
    monkeypatch.setattr(get_settings(), "deployment", "hosted")
    assert client.get("/metrics").status_code == 404  # no token configured: not exposed at all
    monkeypatch.setattr(get_settings(), "metrics_token", SecretStr("m" * 32))
    assert client.get("/metrics").status_code == 401
    assert client.get("/metrics", headers={"Authorization": "Bearer " + "m" * 32}).status_code == 200


def test_liveness_and_readiness(client):
    assert client.get("/v1/live").json() == {"status": "ok"}
    r = client.get("/v1/ready")  # the test app runs without Postgres
    assert r.status_code == 200 and r.json()["checks"]["database"] == "not used"


def test_json_logs_carry_the_request_id_and_extra_fields():
    token = request_id.set("req-123456789")
    try:
        record = logging.LogRecord("askthepage.test", logging.WARNING, __file__, 1, "indexed %s", ("a page",), None)
        record.page_chunks = 12
        line = json.loads(JsonFormatter().format(record))
    finally:
        request_id.reset(token)
    assert line["msg"] == "indexed a page" and line["request_id"] == "req-123456789"
    assert line["level"] == "WARNING" and line["page_chunks"] == 12
