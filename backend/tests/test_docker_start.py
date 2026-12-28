"""The Docker start script's access token: generated once, kept in the data volume, an explicit one wins."""

import importlib
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))


@pytest.fixture
def start(tmp_path, monkeypatch):
    monkeypatch.setenv("ASKTHEPAGE_DATA", str(tmp_path))
    monkeypatch.delenv("API_TOKEN", raising=False)
    import docker_start

    return importlib.reload(docker_start)


def test_a_token_is_generated_once_and_kept(start, tmp_path):
    token, created = start.ensure_token()
    assert created and len(token) >= 40
    assert (tmp_path / "api_token").read_text(encoding="utf-8") == token
    again, created_again = start.ensure_token()  # a restart, or a new image version
    assert again == token and not created_again


def test_an_explicit_token_wins_and_the_placeholder_does_not(start, tmp_path, monkeypatch):
    monkeypatch.setenv("API_TOKEN", "my-own-long-token-0123456789")
    assert start.ensure_token() == ("my-own-long-token-0123456789", False)
    assert not (tmp_path / "api_token").exists()
    monkeypatch.setenv("API_TOKEN", "change-me-to-a-long-random-string")  # copied from .env.example unchanged
    token, created = start.ensure_token()
    assert created and token != "change-me-to-a-long-random-string"
