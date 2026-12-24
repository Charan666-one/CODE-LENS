"""One repository at a time: what the previous one takes with it, and what
it must not.

CodeLens shows a single repository, so a second stored graph was never
reachable from the UI — it was disk, memory in the loaded-graph cache, and
on a public instance other people's source structure sitting behind a
countable `/repos/{id}` with nothing asking who was calling.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from app.core.config import settings
from app.core.graph_cache import cache as graph_cache
from app.graph.schema import (
    Edge,
    EdgeKind,
    KnowledgeGraph,
    Node,
    NodeKind,
    RepoSnapshot,
    SemanticAnnotation,
)
from app.graph.store import SQLiteGraphStore


def _graph(repo: str, sha: str) -> KnowledgeGraph:
    """Two files and the import between them — enough that the cascade has
    rows of every kind to take with it."""
    paths = [f"{repo}/a.py", f"{repo}/b.py"]
    return KnowledgeGraph(
        snapshot=RepoSnapshot(
            repo_url=f"https://github.com/t/{repo}",
            commit_sha=sha,
            primary_language="Python",
            languages={"py": 2},
            file_count=2,
            analyzed_at="2026-01-01T00:00:00+00:00",
        ),
        nodes=[
            Node(
                id=f"file:{p}",
                kind=NodeKind.FILE,
                name=p.rsplit("/", 1)[-1],
                qualified_name=p,
                file_path=p,
                content_hash=f"hash-{p}",
            )
            for p in paths
        ],
        edges=[
            Edge(
                source_id=f"file:{paths[1]}",
                target_id=f"file:{paths[0]}",
                kind=EdgeKind.IMPORTS,
            )
        ],
    )


def _annotation(node_id: str, content_hash: str) -> SemanticAnnotation:
    return SemanticAnnotation(
        node_id=node_id,
        summary="does a thing",
        derived_from=[node_id],
        content_hash=content_hash,
        model="test-model",
        generated_at="2026-01-01T00:00:00+00:00",
    )


@pytest.fixture()
def store(tmp_path: Path) -> SQLiteGraphStore:
    opened = SQLiteGraphStore(tmp_path / "retention.db")
    yield opened
    opened.close()


def test_the_previous_repository_is_deleted(store: SQLiteGraphStore) -> None:
    first = store.save_graph(_graph("alpha", "aaa"))
    second = store.save_graph(_graph("beta", "bbb"))
    assert len(store.list_snapshots()) == 2

    dropped = store.retain_only(second)

    assert dropped == [first]
    assert [row["snapshot_id"] for row in store.list_snapshots()] == [second]
    assert store.load_graph_by_id(first) is None
    assert store.load_graph_by_id(second) is not None


def test_its_nodes_and_edges_go_with_it(store: SQLiteGraphStore) -> None:
    """The rows, not just the snapshot row.

    `ON DELETE CASCADE` only fires because the connection turns
    `foreign_keys` on — without that pragma SQLite accepts the clause and
    silently ignores it, leaving every node and edge of every repository
    ever analysed in the file while `list_snapshots` reported one. That is
    the failure this asserts against, so it counts rows directly rather
    than trusting the loader.
    """
    first = store.save_graph(_graph("alpha", "aaa"))
    store.save_annotations(
        first,
        [
            _annotation("file:alpha/a.py", "hash-alpha/a.py")
        ],
    )
    second = store.save_graph(_graph("beta", "bbb"))

    def rows(table: str, snapshot_id: int) -> int:
        cursor = store._connection.execute(  # noqa: SLF001 - the point of the test
            f"SELECT count(*) FROM {table} WHERE snapshot_id = ?", (snapshot_id,)
        )
        return int(cursor.fetchone()[0])

    assert (rows("nodes", first), rows("edges", first)) == (2, 1)
    assert rows("annotations", first) == 1

    store.retain_only(second)

    assert (rows("nodes", first), rows("edges", first)) == (0, 0)
    assert rows("annotations", first) == 0
    assert (rows("nodes", second), rows("edges", second)) == (2, 1)


def test_paid_for_summaries_survive(store: SQLiteGraphStore) -> None:
    """`summary_cache` sits outside the cascade on purpose.

    A summary belongs to a content hash, not to an analysis run: the same
    function in the same bytes deserves the same sentence whichever
    repository it is reached through. Dropping a snapshot must not throw
    away LLM output that is still valid and was paid for once.
    """
    store.cache_summary(_annotation("file:alpha/a.py", "shared-hash"))
    store.save_graph(_graph("alpha", "aaa"))
    second = store.save_graph(_graph("beta", "bbb"))

    store.retain_only(second)

    assert store.cached_summary("shared-hash") is not None


def test_keeping_the_survivor_is_a_no_op(store: SQLiteGraphStore) -> None:
    """Called when only one snapshot exists — the common case, every run
    after the first. It must not delete the thing it was told to keep."""
    only = store.save_graph(_graph("alpha", "aaa"))

    assert store.retain_only(only) == []
    assert [row["snapshot_id"] for row in store.list_snapshots()] == [only]


def test_the_loaded_graph_cache_lets_go(store: SQLiteGraphStore) -> None:
    """Deleting the rows while the cache still answers for them would leave
    a monorepo's worth of memory held and the API serving a graph that no
    longer exists. The pipeline invalidates; this is the behaviour it needs.
    """
    graph_cache.clear()
    first = store.save_graph(_graph("alpha", "aaa"))
    assert graph_cache.graph(store, first) is not None  # now warm

    store.retain_only(store.save_graph(_graph("beta", "bbb")))
    graph_cache.invalidate(first)

    assert graph_cache.graph(store, first) is None
    graph_cache.clear()


def test_the_policy_can_be_turned_off(monkeypatch: pytest.MonkeyPatch) -> None:
    """The setting is the whole switch: with it off the pipeline does not
    call `retain_only` at all, so history comes back."""
    from app.core import pipeline

    monkeypatch.setattr(settings, "KEEP_ONLY_LATEST_SNAPSHOT", False)
    called: list[int] = []

    class Spy:
        def retain_only(self, snapshot_id: int) -> list[int]:
            called.append(snapshot_id)
            return []

    pipeline._retain_only(Spy(), 7)  # type: ignore[arg-type]
    assert called == []

    monkeypatch.setattr(settings, "KEEP_ONLY_LATEST_SNAPSHOT", True)
    pipeline._retain_only(Spy(), 7)  # type: ignore[arg-type]
    assert called == [7]


def test_tidying_up_never_fails_the_analysis(monkeypatch: pytest.MonkeyPatch) -> None:
    """The graph is built and saved by the time this runs. Failing the whole
    analysis because the *previous* repository would not delete turns a
    housekeeping problem into a user-visible one."""
    from app.core import pipeline

    monkeypatch.setattr(settings, "KEEP_ONLY_LATEST_SNAPSHOT", True)

    class Broken:
        def retain_only(self, snapshot_id: int) -> list[int]:
            raise OSError("disk went away")

    pipeline._retain_only(Broken(), 7)  # type: ignore[arg-type]
