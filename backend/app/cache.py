"""A small bounded cache: least-recently-used eviction plus a time-to-live (PROJECT_PLAN.md §25.1).

In-memory caches that grow with users (an embedder per key, key-check results, Prompt Guard scores) must be
bounded on a hosted backend, or memory grows with every new key. Single-threaded asyncio: no locking needed.
"""

import time
from collections import OrderedDict

from app.telemetry import CACHE


class TTLCache[K, V]:
    def __init__(self, name: str, maxsize: int, ttl_s: float) -> None:
        self.name, self.maxsize, self.ttl_s = name, maxsize, ttl_s
        self._data: OrderedDict[K, tuple[float, V]] = OrderedDict()

    def get(self, key: K) -> V | None:
        item = self._data.get(key)
        if item is None or time.monotonic() - item[0] > self.ttl_s:
            if item is not None:
                del self._data[key]
            CACHE.labels(self.name, "miss").inc()
            return None
        self._data.move_to_end(key)
        CACHE.labels(self.name, "hit").inc()
        return item[1]

    def set(self, key: K, value: V) -> None:
        self._data[key] = (time.monotonic(), value)
        self._data.move_to_end(key)
        while len(self._data) > self.maxsize:
            self._data.popitem(last=False)

    def pop(self, key: K) -> None:
        self._data.pop(key, None)

    def clear(self) -> None:
        self._data.clear()

    def __contains__(self, key: K) -> bool:
        return self.get(key) is not None

    def __len__(self) -> int:
        return len(self._data)
