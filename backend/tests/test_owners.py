"""Per-user data on a hosted backend (PROJECT_PLAN.md §24.5b): a user can never read, find or delete another
user's page, its chunks, its cached answers or its conversation. Self-hosted: everything belongs to "local"."""

import asyncio
import datetime as dt

from app.agent.answer_cache import cache_key
from app.ingestion.chunk import Chunk
from app.principal import LOCAL, current_owner, scoped_thread, use_owner
from app.repository import InMemoryRepository, PageRecord

DAY = dt.date(2026, 12, 28)


def _page(text="Pro costs $12.") -> PageRecord:
    return PageRecord("", "https://x.test", "X", "hash-1", "html", text, 5, 1, "stuff")


def _insert(repo, owner, page=None):
    with use_owner(owner):
        return asyncio.run(repo.insert_page(page or _page(), [Chunk(0, "", "Pro costs $12.", 5)], [[1.0, 0.0]], None))


def test_the_default_owner_is_local_and_threads_keep_their_ids():
    assert current_owner() == LOCAL
    assert scoped_thread("t-1") == "t-1"  # existing self-hosted conversations keep working
    with use_owner("google:123"):
        assert scoped_thread("t-1") == "google:123/t-1"
    assert current_owner() == LOCAL


def test_users_never_see_each_others_pages():
    repo = InMemoryRepository()
    a = _insert(repo, "user-a")
    with use_owner("user-b"):
        assert asyncio.run(repo.get_page(a.id)) is None
        assert asyncio.run(repo.get_page_by_hash("hash-1")) is None  # same content: not found, not shared
        assert asyncio.run(repo.all_chunks(a.id)) == []
        assert asyncio.run(repo.vector_search(a.id, [1.0, 0.0], 5)) == []
        assert asyncio.run(repo.delete_page(a.id)) is False
    with use_owner("user-a"):
        assert asyncio.run(repo.get_page(a.id)).owner_id == "user-a"
        assert len(asyncio.run(repo.all_chunks(a.id))) == 1


def test_the_same_page_gets_its_own_copy_per_user():
    repo = InMemoryRepository()
    a = _insert(repo, "user-a")
    b = _insert(repo, "user-b")
    assert a.id != b.id and {a.owner_id, b.owner_id} == {"user-a", "user-b"}
    again = _insert(repo, "user-a")
    assert again.id == a.id  # the same user: the existing copy


def test_cached_answers_are_per_user():
    repo = InMemoryRepository()
    a = _insert(repo, "user-a")
    with use_owner("user-a"):
        key_a = cache_key(a, "How much is Pro?")
        asyncio.run(repo.put_cached_answer(key_a, a.id, {"answer": "$12"}))
        assert asyncio.run(repo.get_cached_answer(key_a, 7)) == {"answer": "$12"}
    with use_owner("user-b"):
        assert cache_key(a, "How much is Pro?") != key_a
        assert asyncio.run(repo.get_cached_answer(key_a, 7)) is None  # even with the other user's key


def test_free_questions_stop_at_the_limit():
    repo = InMemoryRepository()
    assert [asyncio.run(repo.count_free_question(DAY, "user-a", 3)) for _ in range(5)] == [True] * 3 + [False] * 2
    assert asyncio.run(repo.free_questions(DAY, ["user-a", "*"])) == {"user-a": 3}
    assert asyncio.run(repo.count_free_question(DAY + dt.timedelta(days=1), "user-a", 3)) is True  # a new day
