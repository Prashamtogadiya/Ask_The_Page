"""Week 1 page store: in memory (lost on restart). Week 2 replaces it with Postgres + pgvector."""

from collections import OrderedDict
from dataclasses import dataclass, field
from datetime import UTC, datetime


@dataclass
class Page:
    page_id: str
    url: str
    title: str
    markdown: str
    content_hash: str
    source_type: str
    n_tokens: int
    metadata: dict = field(default_factory=dict)
    created_at: datetime = field(default_factory=lambda: datetime.now(UTC))


class PageStore:
    """Small LRU cache keyed by page_id (derived from the content hash)."""

    def __init__(self, max_pages: int = 50) -> None:
        self._pages: OrderedDict[str, Page] = OrderedDict()
        self._max = max_pages

    def get(self, page_id: str) -> Page | None:
        page = self._pages.get(page_id)
        if page:
            self._pages.move_to_end(page_id)
        return page

    def put(self, page: Page) -> None:
        self._pages[page.page_id] = page
        self._pages.move_to_end(page.page_id)
        while len(self._pages) > self._max:
            self._pages.popitem(last=False)


store = PageStore()
