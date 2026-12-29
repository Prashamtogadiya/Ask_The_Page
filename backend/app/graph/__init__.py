"""The knowledge graph of chat threads (PROJECT_PLAN.md §24.7, C4)."""

import logging

log = logging.getLogger("askthepage.graph")


async def forget_in_graph(*, thread: str | None = None, owner_everything: bool = False) -> None:
    """Remove a forgotten chat (or everything of the current user) from the graph too. If the graph database is
    down, a job retries until it's done: a deleted chat must not live on in the graph."""
    from app.graph.store import get_graph_store
    from app.principal import current_owner

    store = get_graph_store()
    if store is None:
        return
    try:
        if owner_everything:
            await store.delete_owner(current_owner())
        elif thread:
            await store.delete_thread(current_owner(), thread)
    except Exception as e:
        from app.jobs import enqueue

        log.warning("graph deletion postponed (%s): retried by a job", type(e).__name__)
        await enqueue("chat.graph.delete", {"thread": thread} if thread else {}, max_attempts=20)
