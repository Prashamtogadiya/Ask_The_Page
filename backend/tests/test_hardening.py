"""Fail-fast settings checks, request size limits and security headers (PROJECT_PLAN.md §25.1)."""

import pytest
from pydantic import SecretStr

from app.config import Settings
from app.hardening import DEFAULT_MAX_BODY, SettingsError, body_limit, check_settings, validate_settings

GOOD = {"database_url": "postgresql://u:p@db/x", "api_token": "a" * 40}


def settings(**kw) -> Settings:
    return Settings(_env_file=None, **{**GOOD, **kw})


def test_a_sound_self_hosted_configuration_starts():
    assert check_settings(settings()) == ([], [])


@pytest.mark.parametrize(
    ("kw", "error"),
    [
        ({"api_token": "change-me-to-a-long-random-string"}, "API_TOKEN"),
        ({"api_token": "short"}, "API_TOKEN"),
        ({"database_url": ""}, "DATABASE_URL"),
        ({"embed_chain": "gemini-embedding-001,made-up-model"}, "made-up-model"),
        ({"embed_dim": 1536}, "EMBED_DIM"),
        ({"answer_model": " "}, "ANSWER_MODEL"),
        ({"deployment": "hosted"}, "SESSION_SECRET"),
        ({"deployment": "hosted", "session_secret": "s" * 40}, "GOOGLE_CLIENT_IDS"),
        ({"session_days": 365}, "SESSION_DAYS"),
    ],
)
def test_broken_configurations_refuse_to_start(kw, error):
    errors, _ = check_settings(settings(**kw))
    assert any(error in e for e in errors), errors
    with pytest.raises(SettingsError):
        validate_settings(settings(**kw))


def test_a_hosted_configuration_warns_about_risky_choices():
    s = settings(deployment="hosted", session_secret=SecretStr("s" * 40), google_client_ids="c.apps")
    errors, warnings = check_settings(s)
    assert errors == []
    assert any("EXTENSION_ORIGIN" in w for w in warnings) and any("METRICS_TOKEN" in w for w in warnings)


def test_each_route_has_its_own_body_limit():
    assert body_limit("/v1/pdf/extract") == 32 * 1024 * 1024
    assert body_limit("/v1/chat/resume") == 16 * 1024 * 1024
    assert body_limit("/v1/keys/check") == DEFAULT_MAX_BODY


def test_oversized_bodies_are_refused_with_413(client, auth):
    big = b"{" + b" " * (DEFAULT_MAX_BODY + 10) + b"}"
    r = client.post("/v1/keys/check", content=big, headers={**auth, "Content-Type": "application/json"})
    assert r.status_code == 413 and r.json()["detail"]["code"] == "too_large"

    def chunks():  # no Content-Length: counted as it arrives
        yield b'{"provider": "groq", "x": "'
        for _ in range(20):
            yield b"y" * (DEFAULT_MAX_BODY // 10)
        yield b'"}'

    r = client.post("/v1/keys/check", content=chunks(), headers={**auth, "Content-Type": "application/json"})
    assert r.status_code == 413


def test_security_headers_on_every_response(client):
    r = client.get("/v1/live")
    assert r.headers["x-content-type-options"] == "nosniff"
    assert r.headers["cache-control"] == "no-store" and r.headers["x-frame-options"] == "DENY"
    assert "strict-transport-security" not in r.headers  # HTTPS-only header: hosted backends only
