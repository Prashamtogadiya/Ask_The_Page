from fastapi.testclient import TestClient

from app.config import get_settings
from app.main import app

client = TestClient(app)


def test_health_ok():
    r = client.get("/v1/health")
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "ok"
    assert set(body["configured"]) >= {"groq", "google", "jina", "database"}
    assert all(isinstance(v, bool) for v in body["configured"].values())


def test_health_never_leaks_secrets():
    text = client.get("/v1/health").text.lower()
    for marker in ("gsk_", "aiza", "jina_", "postgresql://", "password"):
        assert marker not in text


def _preflight(origin: str):
    return client.options("/v1/health", headers={"Origin": origin, "Access-Control-Request-Method": "GET"})


def test_cors_allows_our_extension_only():
    ours = get_settings().extension_origin or "chrome-extension://" + "a" * 32
    assert _preflight(ours).headers.get("access-control-allow-origin") == ours
    for other in ("https://evil.example", "http://localhost:3000"):
        assert "access-control-allow-origin" not in _preflight(other).headers
    if get_settings().extension_origin:  # pinned: a different extension must be rejected too
        assert "access-control-allow-origin" not in _preflight("chrome-extension://" + "b" * 32).headers
