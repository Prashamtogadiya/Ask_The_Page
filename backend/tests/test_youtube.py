"""YouTube transcripts: URL parsing, sectioning, language choice and error mapping (no network)."""

from dataclasses import dataclass

import pytest
import requests
from youtube_transcript_api import _errors as yt_errors

import app.ingestion.youtube as yt
from app.ingestion.youtube import (
    YouTubeError,
    fetch_transcript,
    fmt_time,
    parse_time,
    snippets_to_markdown,
    video_id_from_url,
)

VID = "aircAruvnKk"


@pytest.mark.parametrize(
    ("url", "vid"),
    [
        (f"https://www.youtube.com/watch?v={VID}", VID),
        (f"https://www.youtube.com/watch?v={VID}&t=42s&list=PL123", VID),
        (f"https://m.youtube.com/watch?v={VID}", VID),
        (f"https://youtu.be/{VID}?t=10", VID),
        (f"https://www.youtube.com/shorts/{VID}", VID),
        (f"https://www.youtube.com/live/{VID}?feature=share", VID),
        (f"https://www.youtube.com/embed/{VID}", VID),
        ("https://www.youtube.com/watch?v=short", None),  # not 11 characters
        ("https://www.youtube.com/@channel", None),
        ("https://www.youtube.com/watch", None),
        (f"https://evil.example.com/watch?v={VID}", None),
        (f"javascript:alert(1)//youtube.com/watch?v={VID}", None),
        ("not a url", None),
    ],
)
def test_video_id_from_url(url, vid):
    assert video_id_from_url(url) == vid


def test_time_formatting_round_trips():
    for s in (0, 5, 65, 599, 3600, 3725, 36000):
        assert parse_time(fmt_time(s)) == s
    assert fmt_time(3725) == "1:02:05" and fmt_time(65) == "1:05"
    assert parse_time("Page 4") is None and parse_time("12:345") is None


def test_snippets_group_into_timestamped_sections_without_caption_noise():
    snips = [
        (0.0, 2.0, "[Music]"),
        (1.5, 3.0, "hello and welcome"),
        (60.0, 3.0, ">> today we talk"),
        (125.0, 2.0, "♪♪ about embeddings"),
    ]
    md = snippets_to_markdown(snips)
    assert md == "## 0:01\n\nhello and welcome today we talk\n\n## 2:05\n\nabout embeddings"


@dataclass
class Snip:
    start: float
    duration: float
    text: str


class Fetched(list):
    def __init__(self, snips, code="en", generated=False):
        super().__init__(snips)
        self.language, self.language_code, self.is_generated = f"lang-{code}", code, generated


@dataclass
class Track:
    language_code: str
    is_generated: bool

    def fetch(self):
        return Fetched(
            [Snip(0, 2, f"text in {self.language_code}"), Snip(10, 5, "more")], self.language_code, self.is_generated
        )


def use_tracks(monkeypatch, tracks=None, error=None, title=("Neural networks", "3Blue1Brown")):
    def fake(video_id):
        if error:
            raise error
        return tracks

    async def fake_title(video_id):
        return title

    monkeypatch.setattr(yt, "_list_transcripts", fake)
    monkeypatch.setattr("app.api.pages.video_title", fake_title)  # no network in tests


def test_language_preference_and_human_captions_first(monkeypatch):
    use_tracks(monkeypatch, [Track("en", True), Track("de", False), Track("en-GB", False)])
    t = fetch_transcript(VID, ["en-US"])
    assert (t.language_code, t.is_generated) == ("en-GB", False)  # en-US → en family, human first
    assert t.duration_s == 15 and t.n_segments == 2 and t.markdown.startswith("## 0:00")
    use_tracks(monkeypatch, [Track("ja", True), Track("fr", False)])
    assert fetch_transcript(VID, ["en-US"]).language_code == "fr"  # no English: any human captions
    use_tracks(monkeypatch, [Track("ja", True)])
    assert fetch_transcript(VID, ["en-US"]).language_code == "ja"  # last resort: auto-generated


@pytest.mark.parametrize(
    ("error", "code"),
    [
        (yt_errors.TranscriptsDisabled(VID), "no_transcript"),
        (yt_errors.AgeRestricted(VID), "no_transcript"),
        (yt_errors.VideoUnavailable(VID), "video_unavailable"),
        (yt_errors.RequestBlocked(VID), "blocked"),
        (yt_errors.IpBlocked(VID), "blocked"),
        (yt_errors.PoTokenRequired(VID), "blocked"),
        (requests.ConnectionError("offline"), "blocked"),
    ],
)
def test_errors_map_to_codes(monkeypatch, error, code):
    use_tracks(monkeypatch, error=error)
    with pytest.raises(YouTubeError) as e:
        fetch_transcript(VID, [])
    assert e.value.code == code


def test_no_tracks_or_empty_captions(monkeypatch):
    use_tracks(monkeypatch, [])
    with pytest.raises(YouTubeError) as e:
        fetch_transcript(VID, [])
    assert e.value.code == "no_transcript"

    class Silent(Track):
        def fetch(self):
            return Fetched([Snip(0, 2, "[Music]"), Snip(3, 2, "♪♪")])

    use_tracks(monkeypatch, [Silent("en", False)])
    with pytest.raises(YouTubeError) as e:
        fetch_transcript(VID, [])
    assert e.value.code == "no_transcript"


# ---------------------------------------------------------------- API
def test_transcript_endpoint(client, auth, monkeypatch):
    use_tracks(monkeypatch, [Track("en", False)])
    r = client.post(
        "/v1/youtube/transcript", json={"url": f"https://youtu.be/{VID}", "languages": ["en-US"]}, headers=auth
    )
    assert r.status_code == 200
    body = r.json()
    assert body["canonical_url"] == f"https://www.youtube.com/watch?v={VID}" and body["markdown"].startswith("## 0:00")
    assert (body["title"], body["channel"]) == ("Neural networks", "3Blue1Brown")
    use_tracks(monkeypatch, [Track("en", False)], title=("", ""))  # oEmbed down: still works, empty title
    assert (
        client.post("/v1/youtube/transcript", json={"url": f"https://youtu.be/{VID}"}, headers=auth).json()["title"]
        == ""
    )


def test_transcript_endpoint_errors(client, auth, monkeypatch):
    r = client.post("/v1/youtube/transcript", json={"url": "https://example.com/watch?v=x"}, headers=auth)
    assert r.status_code == 422 and r.json()["detail"]["code"] == "invalid_video"
    use_tracks(monkeypatch, error=yt_errors.TranscriptsDisabled(VID))
    r = client.post("/v1/youtube/transcript", json={"url": f"https://youtu.be/{VID}"}, headers=auth)
    assert r.status_code == 422 and r.json()["detail"]["code"] == "no_transcript"
    assert client.post("/v1/youtube/transcript", json={"url": f"https://youtu.be/{VID}"}).status_code == 401
