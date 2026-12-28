"""Indexing a repository snapshot, as a background job (PROJECT_PLAN.md §25.2).

1. Chunk every file: code along its syntax tree (cAST), docs and config by lines. No model is involved.
2. Every definition goes into the symbol index (exact-name lookups).
3. Embeddings: chunks of the previous snapshot of the same repository are reused when their code is unchanged (the
   vector key leaves line numbers out, so code that only moved keeps its vector); the rest is embedded, code
   first, up to a cap. Without an embedding key (or quota) the snapshot is searchable by keywords and symbols.
4. The snapshot becomes a page (source_type "repo") whose text is a repo map: folders, files and their main symbols.
   Its metadata says how to link a citation to the file at that commit.
5. The previous snapshot is deleted only once this one is ready.
"""

import asyncio
import hashlib
import logging
from collections import defaultdict

from app.agent.providers import ProviderError
from app.code.chunker import CodeChunk, Symbol, chunk_code, line_chunks
from app.config import get_settings
from app.ingestion.chunk import Chunk
from app.ingestion.embed import QuotaExhaustedError
from app.jobs import JobContext, JobError, handler
from app.repository import PageRecord, get_repository
from app.tokens import count_tokens

log = logging.getLogger("askthepage.code")
REPO_MAP_CHARS = 16_000


def blob_base(host: str, path: str, commit: str) -> str:
    """Where a file lives at that commit: GitHub `/blob/<sha>/`, GitLab (and self-managed) `/-/blob/<sha>/`."""
    if host == "github.com":
        return f"https://github.com/{path}/blob/{commit}/"
    return f"https://{host}/{path}/-/blob/{commit}/"


def line_anchor(host: str, start: int, end: int) -> str:
    return f"#L{start}-L{end}" if host == "github.com" else f"#L{start}-{end}"


def vector_key(c: CodeChunk) -> str:
    """Identity of the embedded text without line numbers: unchanged code that moved keeps its vector."""
    return hashlib.sha256(f"{c.path}\n{' > '.join(c.scope)}\n{c.content}".encode()).hexdigest()[:32]


def embed_text(c: CodeChunk) -> str:
    head = [c.path]
    if c.scope:
        head.append(" > ".join(c.scope))
    if c.defines:
        head.append("defines " + ", ".join(c.defines[:12]))
    return " · ".join(head) + "\n\n" + c.content


def repo_map(files: list[dict], symbols: list[Symbol]) -> str:
    """An outline of the repository (in the spirit of Aider's repo map): each file with its top-level symbols."""
    top: dict[str, list[str]] = defaultdict(list)
    for s in symbols:
        if "." not in s.qualified and len(top[s.path]) < 12:
            top[s.path].append(f"{s.kind} {s.name}")
    lines = []
    for f in files:
        syms = ", ".join(top.get(f["path"], []))
        lines.append(f"- {f['path']} ({f['lines']} lines){': ' + syms if syms else ''}")
    text = "\n".join(lines)
    return text if len(text) <= REPO_MAP_CHARS else text[:REPO_MAP_CHARS].rsplit("\n", 1)[0] + "\n- …"


def _chunk_file(f: dict) -> tuple[list[CodeChunk], list[Symbol]]:
    if f["kind"] == "code":
        return chunk_code(f["path"], f["content"])
    return line_chunks(f["path"], f["content"], f.get("language")), []


@handler("repo.index")
async def index_repo(ctx: JobContext) -> dict:
    repo_store = get_repository()
    repo_id = ctx.job.payload["repo_id"]
    repo = await repo_store.get_repo(repo_id)
    if repo is None:
        raise JobError("not_found", "That repository snapshot is gone.")
    files = await repo_store.repo_files(repo_id)
    ctx.progress(0, len(files), "reading the code")

    # 1–2. chunks and symbols (CPU work, off the event loop in batches)
    chunks: list[CodeChunk] = []
    symbols: list[Symbol] = []
    for start in range(0, len(files), 50):
        batch = files[start : start + 50]
        results = await asyncio.to_thread(lambda b=batch: [_chunk_file(f) for f in b])
        for cs, ss in results:
            chunks.extend(cs)
            symbols.extend(ss)
        ctx.progress(min(start + 50, len(files)), len(files), "reading the code")
    if not chunks:
        raise JobError("empty", "No readable code or docs in that repository.")

    # code first: what questions are about; then docs, then config
    kind_of = {f["path"]: f["kind"] for f in files}
    order = sorted(range(len(chunks)), key=lambda i: {"code": 0, "doc": 1}.get(kind_of.get(chunks[i].path, ""), 2))

    # 3. embeddings: reuse the previous snapshot's for unchanged code, embed the rest (capped)
    s = get_settings()
    prev = await repo_store.latest_ready_repo(repo["host"], repo["path"], repo_id)
    prev_page = await repo_store.get_page(prev["page_id"]) if prev and prev.get("page_id") else None
    reusable = await repo_store.chunk_vectors(prev_page.id) if prev_page else {}
    keys = [vector_key(c) for c in chunks]
    vectors: list[list[float] | None] = [None] * len(chunks)
    embed_model: str | None = prev_page.embed_model if prev_page and reusable else None
    wanted = order[: s.max_code_embed_chunks]
    reused = 0
    if embed_model:
        for i in wanted:
            if keys[i] in reusable:
                vectors[i] = reusable[keys[i]]
                reused += 1
    todo = [i for i in wanted if vectors[i] is None]
    keyword_only_reason = None
    if todo:
        ctx.progress(0, len(todo), "embedding")
        from app.ingestion.service import _embed_with_fallback  # quotas, per-key usage and model fallback

        try:
            new, model = await _embed_with_fallback([embed_text(chunks[i]) for i in todo], f"repo {repo['path']}")
            if embed_model and model != embed_model:  # a different model than the reused vectors: redo those
                redo = [i for i in wanted if vectors[i] is not None]
                again, _ = await _embed_with_fallback([embed_text(chunks[i]) for i in redo], f"repo {repo['path']}")
                for i, v in zip(redo, again, strict=True):
                    vectors[i] = v
                reused = 0
            for i, v in zip(todo, new, strict=True):
                vectors[i] = v
            embed_model = model
        except ProviderError as e:
            if e.kind != "missing_key":
                raise
            keyword_only_reason = "no embedding key"
            vectors, embed_model = [None] * len(chunks), None
        except QuotaExhaustedError:
            keyword_only_reason = "embedding quota used up"
            if reused == 0:
                vectors, embed_model = [None] * len(chunks), None
    ctx.progress(1, 1, "saving")

    # 4. the page: chunks in file order, the repo map as its text
    rows: list[Chunk] = []
    for n, c in enumerate(chunks):
        scope = " > ".join(c.scope)
        rows.append(
            Chunk(
                chunk_no=n,
                heading_path=f"{c.path}:{c.start_line}-{c.end_line}" + (f" · {scope}" if scope else ""),
                content=c.content,
                token_count=count_tokens(c.content),
                meta={
                    "path": c.path,
                    "start_line": c.start_line,
                    "end_line": c.end_line,
                    "language": c.language,
                    "kind": kind_of.get(c.path),
                    "scope": c.scope,
                    "defines": c.defines[:30],
                    "vkey": keys[n],
                },
            )
        )
    stats = {
        "files": len(files),
        "chunks": len(chunks),
        "symbols": len(symbols),
        "embedded": sum(v is not None for v in vectors),
        "reused": reused,
        "keyword_only": keyword_only_reason,
    }
    identity = hashlib.sha256(f"repo|{repo['host']}|{repo['path']}|{repo['commit_sha']}".encode()).hexdigest()
    page = PageRecord(
        id="",
        url=f"https://{repo['host']}/{repo['path']}",
        title=repo["path"],
        content_hash=identity,
        source_type="repo",
        markdown=repo_map(files, symbols),
        n_tokens=sum(r.token_count for r in rows),
        n_chunks=len(rows),
        strategy="rag",
        metadata={
            "repo_id": repo_id,
            "host": repo["host"],
            "path": repo["path"],
            "ref": repo["ref"],
            "commit": repo["commit_sha"],
            "blob_base": blob_base(repo["host"], repo["path"], repo["commit_sha"]),
            "stats": stats,
            **({"keyword_only": True} if embed_model is None else {}),
        },
    )
    stored = await repo_store.insert_page(page, rows, vectors, (embed_model, 768) if embed_model else None)
    await repo_store.insert_symbols(repo_id, symbols)
    await repo_store.finish_repo(repo_id, "ready", stored.id, stats)
    # 5. the previous snapshot of this repository goes, now that this one is ready
    if prev and prev.get("page_id") and prev["page_id"] != stored.id:
        await repo_store.delete_page(prev["page_id"])
    log.info("indexed %s@%s: %s", repo["path"], repo["commit_sha"][:12], stats)
    return {"page_id": stored.id, "repo_id": repo_id, **stats}
