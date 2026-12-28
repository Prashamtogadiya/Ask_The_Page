"""Who a request belongs to (PROJECT_PLAN.md §24.5b): every page, chunk, cached answer and conversation has an owner.

A self-hosted backend has one owner, "local". The hosted backend sets the signed-in user for each request (the
authentication dependency calls `use_owner`), and the repository filters every query by `current_owner()`: no
endpoint can forget to scope its data, because none of them passes the owner around.
"""

from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar

LOCAL = "local"
_owner: ContextVar[str] = ContextVar("askthepage_owner", default=LOCAL)


def current_owner() -> str:
    return _owner.get()


def set_owner(owner: str) -> None:
    """For the request's authentication dependency: the rest of the request runs as this owner."""
    if not owner or len(owner) > 128:
        raise ValueError("invalid owner")
    _owner.set(owner)


@contextmanager
def use_owner(owner: str) -> Iterator[str]:
    token = _owner.set(owner)
    try:
        yield owner
    finally:
        _owner.reset(token)


def scoped_thread(thread_id: str) -> str:
    """The conversation's key in the checkpointer. Self-hosted: the id itself (existing conversations keep working).
    Hosted: namespaced by owner, so a thread id from another user can never open their conversation."""
    owner = current_owner()
    return thread_id if owner == LOCAL else f"{owner}/{thread_id}"
