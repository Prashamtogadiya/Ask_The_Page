"""Reading repository archives safely (PROJECT_PLAN.md §25.2): hostile archives can't escape, exhaust memory or
leak secrets, and the commit id comes from the archive itself."""

import io
import tarfile
import zipfile

import pytest

import app.code.archive as archive_module
from app.code.archive import ArchiveError, read_archive

SHA = "a" * 39 + "b"


def tar_gz(files: dict[str, bytes], comment: str | None = SHA, extra=None) -> bytes:
    buf = io.BytesIO()
    pax = {"comment": comment} if comment else {}
    with tarfile.open(fileobj=buf, mode="w:gz", format=tarfile.PAX_FORMAT, pax_headers=pax) as tar:
        for name, data in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
        for info in extra or []:
            tar.addfile(info)
    return buf.getvalue()


def test_a_github_style_archive_is_read_with_its_commit():
    data = tar_gz(
        {
            "repo-main/src/app.py": b"def main():\n    return 1\n",
            "repo-main/README.md": b"# Repo\n",
            "repo-main/node_modules/x/index.js": b"module.exports = 1\n",
            "repo-main/package-lock.json": b"{}",
            "repo-main/.env": b'OPENAI_API_KEY="sk-proj-realkey0123456789abcdefghij"',
            "repo-main/config.py": b'API_TOKEN = "ghp_' + b"x" * 36 + b'"\n',
        }
    )
    a = read_archive(data)
    assert a.commit == SHA
    assert [f.path for f in a.files] == ["README.md", "config.py", "src/app.py"]  # top folder stripped
    assert a.skipped == {"dependency or build folder": 1, "lockfile": 1, "secrets file": 1}
    config = next(f for f in a.files if f.path == "config.py")
    assert "ghp_" not in config.text and config.secrets_redacted == 1


def test_path_traversal_absolute_paths_and_links_are_never_read():
    link = tarfile.TarInfo("repo-main/evil-link")
    link.type, link.linkname = tarfile.SYMTYPE, "/etc/passwd"
    hard = tarfile.TarInfo("repo-main/hard")
    hard.type, hard.linkname = tarfile.LNKTYPE, "repo-main/src/app.py"
    fifo = tarfile.TarInfo("repo-main/pipe")
    fifo.type = tarfile.FIFOTYPE
    data = tar_gz(
        {
            "repo-main/src/app.py": b"x = 1\n",
            "../../etc/cron.d/evil.py": b"import os\n",
            "/abs/evil.py": b"import os\n",
            "repo-main/../../evil.py": b"import os\n",
            "C:/windows/evil.py": b"import os\n",
        },
        extra=[link, hard, fifo],
    )
    a = read_archive(data)
    assert [f.path for f in a.files] == ["src/app.py"]


def test_a_decompression_bomb_reads_only_up_to_the_caps(monkeypatch):
    monkeypatch.setattr(archive_module, "MAX_TOTAL_BYTES", 10_000)
    bomb = b"a = 1\n" * 2_000_000  # 12 MB of the same line: compresses to almost nothing
    data = tar_gz({"repo-main/big.py": bomb, **{f"repo-main/m{i}.py": b"x = 1\n" * 300 for i in range(20)}})
    assert len(data) < 200_000
    a = read_archive(data)
    assert all(len(f.text) <= 256 * 1024 for f in a.files)  # never more than the per-file cap is read
    assert "too large" not in a.skipped or a.skipped["too large"] == 1
    assert a.truncated and sum(len(f.text) for f in a.files) <= 10_000


def test_too_many_entries_stop_reading(monkeypatch):
    monkeypatch.setattr(archive_module, "MAX_ARCHIVE_ENTRIES", 50)
    a = read_archive(tar_gz({f"repo-main/f{i}.py": b"x = 1\n" for i in range(200)}))
    assert a.truncated and len(a.files) <= 50  # stopped at the cap, not 200


def test_zip_archives_and_their_comment():
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.comment = SHA.encode()
        z.writestr("repo-dev/lib/util.ts", "export const f = (a: number) => a + 1;\n")
        z.writestr("repo-dev/../evil.ts", "x")
        info = zipfile.ZipInfo("repo-dev/link")
        info.external_attr = 0o120777 << 16
        z.writestr(info, "/etc/passwd")
    a = read_archive(buf.getvalue())
    assert a.commit == SHA and [f.path for f in a.files] == ["lib/util.ts"]


def test_without_a_commit_in_the_header_it_is_unknown():
    assert read_archive(tar_gz({"r/a.py": b"x=1\n"}, comment=None)).commit is None


@pytest.mark.parametrize("data", [b"", b"hello", b"\x1f\x8b\x08\x00garbage", b"PK\x03\x04garbage"])
def test_damaged_or_wrong_uploads_are_refused(data):
    with pytest.raises(ArchiveError):
        read_archive(data)


def test_gitattributes_generated_paths_are_skipped():
    a = read_archive(
        tar_gz({"r/.gitattributes": b"gen/** linguist-generated\n", "r/gen/api.py": b"x=1\n", "r/src/a.py": b"y=2\n"})
    )
    assert [f.path for f in a.files] == ["src/a.py"]


def test_archives_without_a_top_folder_keep_their_paths():
    # `git archive` output has no top folder: nothing may be stripped (a README in a subfolder must not collide
    # with the root one, and root files must not be dropped)
    a = read_archive(
        tar_gz({"README.md": b"# Root\n", "backend/README.md": b"# Backend\n", "backend/app.py": b"x=1\n"})
    )
    assert [f.path for f in a.files] == ["README.md", "backend/README.md", "backend/app.py"]
