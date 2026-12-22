"""YouTube transcript → Markdown with timestamped sections (youtube-transcript-api). Nothing is stored here.

Snippets are grouped into ~2-minute sections headed by their start time ("## 3:20"), so a citation's
section is a timestamp and the panel can seek the video there. Verified week 5 from a home connection
(transcripts in ~2 s); YouTube may block datacenter IPs, which maps to a "blocked" fallback.
"""

import logging
import re
from dataclasses import dataclass
from urllib.parse import parse_qs, urlparse

import httpx
import requests
from youtube_transcript_api import YouTubeTranscriptApi
from youtube_transcript_api import _errors as yt_errors

log = logging.getLogger("askthepage.youtube")

SECTION_SECONDS = 120
VIDEO_ID = re.compile(r"^[A-Za-z0-9_-]{11}$")
TIMESTAMP_HEADING = re.compile(r"^(?:(\d+):)?(\d{1,2}):(\d{2})$")
# caption-only noise: "[Music]", "[Applause]", "♪♪♪", ">>" speaker-change marks
_NOISE = re.compile(r"\[(?:music|applause|laughter|silence|inaudible|cheering|♪+)\]|♪+|^>>\s*|\s>>\s", re.I)
_HOSTS = {"youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be", "www.youtu.be"}


class YouTubeError(Exception):
    """code: invalid_video (bad link) · video_unavailable (removed/private) · no_transcript · blocked."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(frozen=True)
class VideoTranscript:
    video_id: str
    markdown: str
    language: str
    language_code: str
    is_generated: bool
    duration_s: int
    n_segments: int


def video_id_from_url(url: str) -> str | None:
    """watch?v=, youtu.be/, /shorts/, /live/, /embed/ on youtube.com, m.youtube.com and youtu.be."""
    try:
        u = urlparse(url.strip())
    except ValueError:
        return None
    if u.scheme not in {"http", "https"} or (u.hostname or "").lower() not in _HOSTS:
        return None
    host = (u.hostname or "").lower()
    parts = [p for p in u.path.split("/") if p]
    if host.endswith("youtu.be"):
        candidate = parts[0] if parts else ""
    elif u.path == "/watch":
        candidate = (parse_qs(u.query).get("v") or [""])[0]
    elif len(parts) >= 2 and parts[0] in {"shorts", "live", "embed"}:
        candidate = parts[1]
    else:
        return None
    return candidate if VIDEO_ID.match(candidate) else None


def fmt_time(seconds: float) -> str:
    s = int(seconds)
    h, rem = divmod(s, 3600)
    m, sec = divmod(rem, 60)
    return f"{h}:{m:02d}:{sec:02d}" if h else f"{m}:{sec:02d}"


def parse_time(label: str) -> int | None:
    m = TIMESTAMP_HEADING.match(label.strip())
    if not m:
        return None
    h, mnt, sec = int(m.group(1) or 0), int(m.group(2)), int(m.group(3))
    return h * 3600 + mnt * 60 + sec


def _clean(text: str) -> str:
    text = _NOISE.sub(" ", text.replace("\n", " "))
    return re.sub(r"\s+", " ", text).strip()


def snippets_to_markdown(snippets: list[tuple[float, float, str]], section_s: int = SECTION_SECONDS) -> str:
    """(start, duration, text) → "## m:ss" sections of about `section_s` seconds of speech."""
    sections: list[str] = []
    start: float | None = None
    buf: list[str] = []
    for s_start, _dur, raw in snippets:
        text = _clean(raw)
        if not text:
            continue
        if start is None:
            start = s_start
        elif s_start - start >= section_s and buf:
            sections.append(f"## {fmt_time(start)}\n\n{' '.join(buf)}")
            start, buf = s_start, []
        buf.append(text)
    if buf and start is not None:
        sections.append(f"## {fmt_time(start)}\n\n{' '.join(buf)}")
    return "\n\n".join(sections)


def _pick(transcripts, preferred: list[str]):
    """Preferred languages first (human captions before auto-generated), then any human, then anything."""
    items = list(transcripts)

    def base(code: str) -> str:
        return code.lower().split("-")[0]

    for lang in preferred:
        for generated in (False, True):
            for t in items:
                if t.is_generated == generated and (
                    t.language_code.lower() == lang.lower() or base(t.language_code) == base(lang)
                ):
                    return t
    return next((t for t in items if not t.is_generated), None) or (items[0] if items else None)


async def video_title(video_id: str) -> tuple[str, str]:
    """(title, channel) from YouTube's oEmbed endpoint; ("", "") if unavailable. The tab title can lag
    behind when YouTube switches videos without a reload, so this is the reliable source."""
    try:
        async with httpx.AsyncClient(timeout=5) as client:
            r = await client.get(
                "https://www.youtube.com/oembed",
                params={"url": f"https://www.youtube.com/watch?v={video_id}", "format": "json"},
            )
        if r.status_code != 200:
            return "", ""
        data = r.json()
        return str(data.get("title") or "")[:300], str(data.get("author_name") or "")[:200]
    except (httpx.HTTPError, ValueError):
        return "", ""


# Swappable for tests (no network): returns the TranscriptList for a video id.
def _list_transcripts(video_id: str):
    return YouTubeTranscriptApi().list(video_id)


def fetch_transcript(video_id: str, preferred_languages: list[str]) -> VideoTranscript:
    if not VIDEO_ID.match(video_id):
        raise YouTubeError("invalid_video", "That isn't a valid YouTube video link.")
    try:
        chosen = _pick(_list_transcripts(video_id), [*preferred_languages, "en"])
        if chosen is None:
            raise YouTubeError("no_transcript", "This video has no captions.")
        fetched = chosen.fetch()
    except YouTubeError:
        raise
    except (yt_errors.TranscriptsDisabled, yt_errors.NoTranscriptFound) as e:
        raise YouTubeError("no_transcript", "This video has no captions.") from e
    except (yt_errors.AgeRestricted, yt_errors.VideoUnplayable) as e:
        raise YouTubeError(
            "no_transcript", "YouTube doesn't share captions for this video (age-restricted or not playable)."
        ) from e
    except (yt_errors.VideoUnavailable, yt_errors.InvalidVideoId) as e:
        raise YouTubeError("video_unavailable", "This video is unavailable (removed, private or a bad link).") from e
    except (yt_errors.CouldNotRetrieveTranscript, requests.RequestException) as e:
        # RequestBlocked/IpBlocked, PoTokenRequired, consent, unparsable data, network errors
        log.warning("transcript fetch failed for %s: %s", video_id, type(e).__name__)
        raise YouTubeError("blocked", "YouTube didn't return the captions right now.") from e

    snippets = [(s.start, s.duration, s.text) for s in fetched]
    markdown = snippets_to_markdown(snippets)
    if not markdown.strip():
        raise YouTubeError("no_transcript", "This video's captions are empty.")
    last = snippets[-1] if snippets else (0.0, 0.0, "")
    return VideoTranscript(
        video_id=video_id,
        markdown=markdown,
        language=fetched.language,
        language_code=fetched.language_code,
        is_generated=fetched.is_generated,
        duration_s=int(last[0] + last[1]),
        n_segments=len(snippets),
    )
