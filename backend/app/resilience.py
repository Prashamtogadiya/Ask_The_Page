"""Staying up when a provider doesn't (PROJECT_PLAN.md §25.1).

- **Circuit breaker per provider.** Repeated outages (5xx, timeouts, connection errors) open it: calls fail at once
  instead of each waiting for a timeout, so answers go to the backup model straight away. After a cool-down one
  trial call is let through (half-open); success closes it. A rate limit or a rejected key doesn't count: those are
  about one key, not the provider being down. Per process: each instance learns on its own, as usual for breakers.
- **Concurrency cap per provider** (a bulkhead): one slow provider can't take every worker.
- **Backoff with full jitter** for retries, so clients that failed together don't retry together.
"""

import asyncio
import logging
import random
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from app.telemetry import CIRCUIT_OPEN

log = logging.getLogger("askthepage.resilience")

FAILURES_TO_OPEN = 5
OPEN_SECONDS = 30.0
MAX_CONCURRENT = 32  # calls in flight per provider, per process
WAIT_FOR_SLOT_S = 20.0


class CircuitOpenError(Exception):
    def __init__(self, provider: str, retry_in: float) -> None:
        super().__init__(f"{provider} circuit open")
        self.provider, self.retry_in = provider, retry_in


class CircuitBreaker:
    def __init__(self, name: str, failures_to_open: int = FAILURES_TO_OPEN, open_seconds: float = OPEN_SECONDS):
        self.name, self.failures_to_open, self.open_seconds = name, failures_to_open, open_seconds
        self.failures = 0
        self.opened_at: float | None = None
        self.trial_running = False

    @property
    def state(self) -> str:
        if self.opened_at is None:
            return "closed"
        return "half_open" if time.monotonic() - self.opened_at >= self.open_seconds else "open"

    def check(self) -> None:
        """Raise CircuitOpenError when calls shouldn't be tried now; in half-open, let one trial call through."""
        state = self.state
        if state == "closed":
            return
        if state == "half_open" and not self.trial_running:
            self.trial_running = True
            return
        retry_in = max(0.0, self.open_seconds - (time.monotonic() - (self.opened_at or 0)))
        raise CircuitOpenError(self.name, retry_in)

    def success(self) -> None:
        if self.opened_at is not None:
            log.info("circuit for %s closed again", self.name)
        self.failures, self.opened_at, self.trial_running = 0, None, False
        CIRCUIT_OPEN.labels(self.name).set(0)

    def failure(self) -> None:
        """An outage-type failure (not a rate limit or a bad key)."""
        self.trial_running = False
        if self.opened_at is not None:  # the trial failed: open again for a full cool-down
            self.opened_at = time.monotonic()
            return
        self.failures += 1
        if self.failures >= self.failures_to_open:
            self.opened_at = time.monotonic()
            CIRCUIT_OPEN.labels(self.name).set(1)
            log.warning("circuit for %s opened after %d failures in a row", self.name, self.failures)

    def neutral(self) -> None:
        """The call ended in a way that says nothing about an outage (rate limit, bad key, our own cancellation)."""
        self.trial_running = False


_breakers: dict[str, CircuitBreaker] = {}
_slots: dict[str, asyncio.Semaphore] = {}


def breaker(provider: str) -> CircuitBreaker:
    if provider not in _breakers:
        _breakers[provider] = CircuitBreaker(provider)
    return _breakers[provider]


def reset_all() -> None:
    """Tests: forget every breaker and slot."""
    _breakers.clear()
    _slots.clear()


OUTAGE_KINDS = {"unavailable"}


@asynccontextmanager
async def guarded(provider: str) -> AsyncIterator[None]:
    """Around one provider call: refuse while its circuit is open, wait for a free slot (bounded), and report the
    outcome to the breaker. The caller's exception passes through unchanged."""
    from app.agent.providers import classify

    b = breaker(provider)
    b.check()
    slots = _slots.setdefault(provider, asyncio.Semaphore(MAX_CONCURRENT))
    try:
        await asyncio.wait_for(slots.acquire(), WAIT_FOR_SLOT_S)
    except TimeoutError:
        b.neutral()
        raise CircuitOpenError(provider, 1.0) from None  # saturated: fail fast like an open circuit
    try:
        yield
    except asyncio.CancelledError:
        b.neutral()
        raise
    except Exception as e:
        err = classify(e, provider)
        if err is not None and err.kind in OUTAGE_KINDS:
            b.failure()
        else:
            b.neutral()
        raise
    else:
        b.success()
    finally:
        slots.release()


def backoff(attempt: int, base: float = 0.5, cap: float = 20.0) -> float:
    """Full-jitter exponential backoff: a random wait in [0, min(cap, base * 2^attempt)]."""
    return random.uniform(0, min(cap, base * (2**attempt)))
