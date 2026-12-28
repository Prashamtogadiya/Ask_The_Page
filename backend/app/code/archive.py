"""Reading a repository archive safely (PROJECT_PLAN.md §25.2).

The extension downloads the archive with the browser's own access (GitHub `…/archive/<ref>.tar.gz`, GitLab
`…/-/archive/<ref>/…tar.gz`, or a .zip) and uploads it here. An archive is untrusted input:
- members with absolute paths, `..`, links, devices or FIFOs are never read (path traversal, link tricks);
- a decompression bomb can't exhaust memory: each file is read up to the per-file cap, and reading stops at the
  total cap and at the entry-count cap;
- nothing is ever written to disk: members are read into memory, filtered, and secrets redacted.
The commit id comes from the archive itself: `git archive` writes it into the tar's pax header (`comment`) and the
zip's comment, so citations can point at the exact commit.
"""

import io
import re
import tarfile
import zipfile
from dataclasses import dataclass, field

from app.code.files import MAX_FILE_BYTES, MAX_FILES, attribute_patterns, decide
from app.code.languages import language_for_path
from app.code.secrets import redact

MAX_ARCHIVE_ENTRIES = 50_000  # members looked at, kept or not
MAX_TOTAL_BYTES = 40 * 1024 * 1024  # text kept from one archive
_SHA = re.compile(r"\b[0-9a-f]{40}\b")


class ArchiveError(ValueError):
    """The upload isn't a readable archive (→ 422 with this message)."""


@dataclass
class RepoFile:
    path: str
    text: str
    kind: str  # code | doc | config
    secrets_redacted: int = 0
    language: str | None = None


@dataclass
class RepoArchive:
    commit: str | None
    files: list[RepoFile] = field(default_factory=list)
    skipped: dict[str, int] = field(default_factory=dict)  # reason → count
    truncated: bool = False  # caps reached: not every file was read


def _safe_path(name: str) -> str | None:
    """The member's path, normalized, or None when unsafe (absolute, a drive letter, backslashes, `..`)."""
    if name.startswith(("/", "\\")) or re.match(r"^[A-Za-z]:", name) or "\\" in name:
        return None
    parts = [p for p in name.split("/") if p not in ("", ".")]
    if not parts or ".." in parts:
        return None
    return "/".join(parts)


def _strip_top_folder(raw: list[tuple[str, bytes, int]]) -> list[tuple[str, bytes, int]]:
    """GitHub and GitLab archives put everything in one top folder (`repo-<ref>/`); `git archive` doesn't. Strip it
    only when every file shares it."""
    tops = {path.split("/", 1)[0] for path, _, _ in raw}
    if len(tops) == 1 and all("/" in path for path, _, _ in raw):
        return [(path.split("/", 1)[1], content, size) for path, content, size in raw]
    return raw


def read_archive(data: bytes) -> RepoArchive:
    if data[:2] == b"\x1f\x8b" or data[:262][257:262] == b"ustar":
        return _read_tar(data)
    if data[:4] == b"PK\x03\x04":
        return _read_zip(data)
    raise ArchiveError("That isn't a .tar.gz or .zip archive.")


def _collect(out: RepoArchive, raw: list[tuple[str, bytes, int]]) -> RepoArchive:
    raw = _strip_top_folder(raw)
    gitattributes = next((c.decode("utf-8", "replace") for p, c, _ in raw if p == ".gitattributes"), "")
    patterns = attribute_patterns(gitattributes)
    total = 0
    for path, content, size in raw:
        decision = decide(path, size, content[:8192], patterns)
        if not decision.keep:
            out.skipped[decision.reason] = out.skipped.get(decision.reason, 0) + 1
            continue
        if len(out.files) >= MAX_FILES or total + len(content) > MAX_TOTAL_BYTES:
            out.truncated = True
            out.skipped["over the repository caps"] = out.skipped.get("over the repository caps", 0) + 1
            continue
        try:
            text = content.decode("utf-8")
        except UnicodeDecodeError:
            out.skipped["binary or not UTF-8"] = out.skipped.get("binary or not UTF-8", 0) + 1
            continue
        text, found = redact(text)
        total += len(content)
        out.files.append(RepoFile(path, text, decision.kind, found, language_for_path(path)))
    out.files.sort(key=lambda f: f.path)
    return out


def _read_tar(data: bytes) -> RepoArchive:
    try:
        tar = tarfile.open(fileobj=io.BytesIO(data), mode="r:*")
    except (tarfile.TarError, OSError, EOFError) as e:
        raise ArchiveError("The archive can't be read (damaged or not a tar.gz).") from e
    commit = None
    raw: list[tuple[str, bytes, int]] = []
    entries = 0
    truncated = False
    read_bytes = 0
    with tar:
        try:
            for member in tar:
                entries += 1
                if entries > MAX_ARCHIVE_ENTRIES:
                    truncated = True
                    break
                if commit is None:
                    commit = _commit_from(tar.pax_headers.get("comment", ""))
                if not member.isreg():  # links, devices, FIFOs, folders: never read
                    continue
                path = _safe_path(member.name)
                if path is None:
                    continue
                size = member.size
                f = tar.extractfile(member)
                if f is None:
                    continue
                # read at most a little over the per-file cap: a 10 GB "file" costs nothing
                content = f.read(min(size, MAX_FILE_BYTES + 1))
                read_bytes += len(content)
                if read_bytes > MAX_TOTAL_BYTES * 3:  # far more than we'd keep: stop
                    truncated = True
                    break
                raw.append((path, content, size))
        except (tarfile.TarError, OSError, EOFError) as e:
            if not raw:
                raise ArchiveError("The archive can't be read (damaged or not a tar.gz).") from e
            truncated = True  # a damaged tail: keep what was read
    out = _collect(RepoArchive(commit), raw)
    out.truncated = out.truncated or truncated
    return out


def _read_zip(data: bytes) -> RepoArchive:
    try:
        z = zipfile.ZipFile(io.BytesIO(data))
    except (zipfile.BadZipFile, OSError) as e:
        raise ArchiveError("The archive can't be read (damaged or not a zip).") from e
    commit = _commit_from(z.comment.decode("utf-8", "replace"))
    raw: list[tuple[str, bytes, int]] = []
    truncated = False
    read_bytes = 0
    with z:
        for i, info in enumerate(z.infolist()):
            if i >= MAX_ARCHIVE_ENTRIES:
                truncated = True
                break
            if info.is_dir() or (info.external_attr >> 16) & 0o170000 == 0o120000:  # folders, symlinks
                continue
            path = _safe_path(info.filename)
            if path is None:
                continue
            with z.open(info) as f:
                content = f.read(min(info.file_size, MAX_FILE_BYTES + 1))
            read_bytes += len(content)
            if read_bytes > MAX_TOTAL_BYTES * 3:
                truncated = True
                break
            raw.append((path, content, info.file_size))
    out = _collect(RepoArchive(commit), raw)
    out.truncated = out.truncated or truncated
    return out


def _commit_from(comment: str) -> str | None:
    m = _SHA.search(comment or "")
    return m.group(0) if m else None
