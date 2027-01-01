"""`GraphView.subgraph` is memoised, and that is a correctness-shaped claim.

The cache exists because `subgraph` is a whole-graph rebuild and the query
layer asks for the same two or three kind-sets relentlessly: `explain` on a
320-member file asked 643 times, which was 93% of its runtime and turned a
node click into an 18-second wait against the deployed graph.

Two things have to stay true for that cache to be safe, and both are tested
here rather than asserted in a comment: the same kind-set must come back as
the *same object* (otherwise there is no cache), and different kind-sets must
never collide (otherwise a dependency question would silently walk CONTAINS
edges and answer a different question than the one asked).
"""

from __future__ import annotations

from pathlib import Path

import pytest

from app.graph.schema import EdgeKind
from app.graph.traversal import GraphView
from app.parser import parse_repository

BACKEND_DIR = Path(__file__).resolve().parent.parent
TINY_PYTHON = BACKEND_DIR / "fixtures" / "tiny_python" / "repo"

DEPENDENCY_KINDS = {EdgeKind.CALLS, EdgeKind.IMPORTS}


@pytest.fixture(scope="module")
def tiny() -> GraphView:
    return GraphView(parse_repository(TINY_PYTHON))


def test_the_same_kinds_are_built_once(tiny: GraphView) -> None:
    """Identity, not equality: equal-but-rebuilt would still be the bug."""
    first = tiny.subgraph(DEPENDENCY_KINDS)
    second = tiny.subgraph(DEPENDENCY_KINDS)
    assert first is second


def test_the_key_is_the_kinds_not_the_set_object(tiny: GraphView) -> None:
    """Callers pass fresh set literals every time; a key built from the set's
    identity would cache nothing while looking like it worked."""
    assert tiny.subgraph({EdgeKind.CALLS, EdgeKind.IMPORTS}) is tiny.subgraph(
        {EdgeKind.IMPORTS, EdgeKind.CALLS}
    )


def test_different_kinds_do_not_collide(tiny: GraphView) -> None:
    """The failure this guards against is silent and wrong, not slow: a
    dependency walk served the CONTAINS graph still returns an answer."""
    dependencies = tiny.subgraph(DEPENDENCY_KINDS)
    containment = tiny.subgraph({EdgeKind.CONTAINS})
    assert dependencies is not containment

    for _, _, attributes in dependencies.edges(data=True):
        assert attributes["kind"] in DEPENDENCY_KINDS
    for _, _, attributes in containment.edges(data=True):
        assert attributes["kind"] is EdgeKind.CONTAINS


def test_a_cached_subgraph_still_answers_correctly(tiny: GraphView) -> None:
    """The cache must not change what the walks say. shapes.py and main.py
    both import calculator.py, before and after the first build."""
    calculator = "file:calculator.py"
    expected = tiny.dependents_of(calculator, DEPENDENCY_KINDS)
    assert {"file:shapes.py", "file:main.py"} <= expected
    assert tiny.dependents_of(calculator, DEPENDENCY_KINDS) == expected


def test_the_rebuild_happens_once_across_many_walks() -> None:
    """The performance property itself, pinned by counting real rebuilds.

    Without the cache this count is one per walk; `explain` makes one walk
    per member of the clicked node, which is where the 643 came from.
    """
    view = GraphView(parse_repository(TINY_PYTHON))
    builds = 0
    original = view.g.edges

    def counting_edges(*args: object, **kwargs: object) -> object:
        nonlocal builds
        if kwargs.get("data"):
            builds += 1
        return original(*args, **kwargs)

    view.g.edges = counting_edges  # type: ignore[method-assign]
    for node_id in list(view.nodes_by_id)[:20]:
        view.dependents_of(node_id, DEPENDENCY_KINDS)
    assert builds == 1
