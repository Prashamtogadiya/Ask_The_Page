"""Freeze eval pages: copy each page's stored Markdown from the DB into evals/snapshots/<slug>.md.

Run from backend/:   uv run python scripts/export_snapshots.py
Snapshots are git-ignored (third-party content); evals/pages.json (URLs) is committed.
"""

import asyncio
import json
import sys
from pathlib import Path

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))
from app.db import close_pool, get_pool, open_pool  # noqa: E402

sys.stdout.reconfigure(encoding="utf-8")


async def main() -> int:
    pages = json.loads((BACKEND / "evals" / "pages.json").read_text(encoding="utf-8"))
    out_dir = BACKEND / "evals" / "snapshots"
    await open_pool()
    missing = 0
    try:
        async with get_pool().connection() as conn:
            for p in pages:
                row = await (
                    await conn.execute(
                        "SELECT title, markdown, n_tokens FROM pages WHERE url LIKE %s "
                        "ORDER BY created_at DESC LIMIT 1",
                        (p["url"].split("#")[0].rstrip("/") + "%",),
                    )
                ).fetchone()
                if not row:
                    print(f"❌ {p['slug']}: not in the database — open {p['url']} with the extension first")
                    missing += 1
                    continue
                header = f"<!-- url: {p['url']} | title: {row['title']} -->\n"
                (out_dir / f"{p['slug']}.md").write_text(header + row["markdown"], encoding="utf-8")
                print(f"✅ {p['slug']}: {row['n_tokens']:,} tokens")
    finally:
        await close_pool()
    return 1 if missing else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main(), loop_factory=asyncio.SelectorEventLoop))
