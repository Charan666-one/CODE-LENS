"""The checkpointed pipeline — ARCHITECTURE.md's "pipeline with checkpoints".

Sequential, resumable stages, each reporting completion:

    cloned -> parsed -> metrics -> graph_built           (CP-1.4 + CP-1.5)
    ... -> embeddings -> summaries -> ready              (Stage 3)

Two properties are load-bearing:

* **Idempotent and hash-keyed.** The commit sha is the key. If the store
  already holds a graph for (repo_url, commit_sha), the run skips straight to
  done — re-analysis costs nothing when nothing changed (Constitution 4).
* **Observable.** Every stage completion calls the progress callback. This is
  the single source EXPERIENCE.md's "Understanding…" UI reads from — the
  progress theater and the engineering telemetry are the same events, so the
  UI cannot lie about progress (honest theater).
"""

from __future__ import annotations

import hashlib
import logging
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from enum import Enum
from pathlib import Path

from app.core.config import settings
from app.core.graph_cache import cache
from app.graph.co_change import co_change_edges
from app.graph.coverage import link_tests
from app.graph.ownership import ownership
from app.graph.schema import KnowledgeGraph, NodeKind
from app.graph.store import GraphStore
from app.ingestion import IngestedRepo, ingest
from app.ingestion.git_history import apply_history, histories_from_commits, read_log
from app.parser import PARSED_EXTENSIONS, PARSER_VERSION, parse_ingested

logger = logging.getLogger(__name__)


class Stage(str, Enum):
    CLONED = "cloned"
    PARSED = "parsed"
    METRICS = "metrics"  # git-lite temporal pass (CP-1.5)
    GRAPH_BUILT = "graph_built"


@dataclass(frozen=True)
class StageReport:
    """One completed stage: what it was, what it cost, what it found.

    `detail` is the stage's own measurement in one short phrase — the files
    the clone actually contained, the nodes the parse actually emitted. It
    exists so the loading UI can say *what happened* rather than only that
    something did, and it is a count taken from the result, never an estimate
    of remaining work. A stage that measured nothing leaves it `None` rather
    than inventing a plausible-looking number.
    """

    stage: Stage
    seconds: float
    skipped: bool
    detail: str | None = None


#: Called after every stage, with that stage's report.
ProgressCallback = Callable[[StageReport], None]


@dataclass
class PipelineResult:
    """What a run produced, and what it cost."""

    graph: KnowledgeGraph
    snapshot_id: int
    skipped: bool  # True when the hash key made the whole run a no-op
    stages: list[StageReport] = field(default_factory=list)


#: One pipeline at a time per source.
#:
#: A repository clones to a path derived from its name, so two runs of the
#: same repo share a working tree — and the first thing a clone does is
#: `rmtree` it. Job dedupe (api/routes.py) stops the common case of asking
#: twice, but nothing stopped two *different* callers, and the failure is
#: ugly: one run deletes the tree another is parsing, leaving a half-clone
#: and a job wedged on "running".
#:
#: Serialising by source is the whole fix, and it costs nothing real: the
#: second run finds the content hash unchanged and returns from the skip
#: check immediately. Different repositories are untouched and still run in
#: parallel.
_SOURCE_LOCKS: dict[str, threading.Lock] = {}
_LOCKS_GUARD = threading.Lock()


def _lock_for(source: str) -> threading.Lock:
    with _LOCKS_GUARD:
        return _SOURCE_LOCKS.setdefault(source, threading.Lock())


class UnreadableRepositoryError(RuntimeError):
    """No file in the repository is in a language this parser can read.

    A distinct type because the API answers it differently from a crash:
    nothing went wrong, the request simply cannot be satisfied, and the
    caller deserves to be told which languages would work.
    """


#: Below this share of a repository's code files, the graph stops being a
#: thin view of the repository and becomes a misleading one. Deliberately
#: low: a repository that is mostly readable should always be analysed and
#: its gap merely reported, never refused.
_MIN_READABLE_SHARE = 0.2


def _nothing_to_read(ingested: IngestedRepo, readable: int) -> str:
    """Say what was found and what would have worked, in one sentence."""
    present = ingested.snapshot.unsupported_languages
    if present:
        found = ", ".join(
            f"{language} ({count:,} file{'s' if count != 1 else ''})"
            for language, count in list(present.items())[:3]
        )
        seen = f"This repository is {found}."
    else:
        seen = "No source files were found at all."
    read = (
        "Nothing here can be analysed yet"
        if readable == 0
        else f"Only {readable:,} file{'s' if readable != 1 else ''} here could be read"
    )
    return (
        f"CodeLens reads Python, JavaScript and TypeScript. {seen} "
        f"{read}, so no graph was built — one drawn from that little of a "
        "repository would show you something other than your project."
    )


def run_pipeline(
    source: str | Path,
    store: GraphStore,
    *,
    workdir: Path | None = None,
    max_size_mb: int | None = None,
    on_progress: ProgressCallback | None = None,
) -> PipelineResult:
    """Run source -> snapshot -> facts -> stored graph, skipping paid-for work."""
    with _lock_for(str(source)):
        return _run_pipeline_locked(
            source, store, workdir=workdir, max_size_mb=max_size_mb, on_progress=on_progress
        )


def _run_pipeline_locked(
    source: str | Path,
    store: GraphStore,
    *,
    workdir: Path | None = None,
    max_size_mb: int | None = None,
    on_progress: ProgressCallback | None = None,
) -> PipelineResult:
    stages: list[StageReport] = []

    def report(
        stage: Stage, seconds: float, skipped: bool, detail: str | None = None
    ) -> None:
        entry = StageReport(stage, seconds, skipped, detail)
        stages.append(entry)
        if on_progress is not None:
            on_progress(entry)

    # Stage 1 — cloned. Always runs: acquiring the source is what tells us the
    # commit sha, and the sha is what everything after keys on.
    started = time.monotonic()
    ingested: IngestedRepo = ingest(source, workdir=workdir, max_size_mb=max_size_mb)
    readable = len(ingested.parseable_files)
    report(
        Stage.CLONED,
        time.monotonic() - started,
        False,
        f"{readable:,} of {ingested.snapshot.file_count:,} files · "
        f"{ingested.snapshot.primary_language}",
    )

    # Too little to read is a failure, and it has to say so here.
    #
    # It used to sail straight past this point: a Java repository cloned
    # fine, reported "212 files · Java", parsed into a graph of exactly one
    # node, and handed the canvas an empty scene with `status: done` on it.
    # Every honest signal the product has — the confidence ladder, the
    # Ledger, the refusal to show an accuracy badge — is undone by a blank
    # screen that claims to be an answer.
    #
    # The bar is a *share* of the code, not zero, and that distinction is
    # the whole fix. `golang/example` is 37 Go files and one stray
    # parseable one: a zero-check passes it, and the reader gets a canvas
    # holding a single dot for a repository they know is full of code. A
    # graph drawn from 3% of the source is not a thin picture of that
    # repository, it is a picture of something else.
    unreadable = sum(ingested.snapshot.unsupported_languages.values())
    code_files = readable + unreadable
    if code_files and readable / code_files < _MIN_READABLE_SHARE:
        raise UnreadableRepositoryError(_nothing_to_read(ingested, readable))

    # The skip check — is this exact repository state already analysed? The
    # commit sha finds the candidate row, but the *content digest* decides:
    # a local working tree can be dirty (HEAD unchanged, files edited), and a
    # tree outside git has no sha at all ("unknown"). Matching file hashes
    # prove identical parser input either way. Content is the truth; the sha
    # is only the lookup key.
    snapshot = ingested.snapshot
    existing_id = store.find_snapshot(snapshot.repo_url, snapshot.commit_sha)

    if existing_id is not None:
        graph = store.load_graph(snapshot.repo_url, snapshot.commit_sha)
        assert graph is not None  # find_snapshot just said it exists
        # Same bytes AND the same parser. A graph built by an older parser
        # is a faithful record of what an older CodeLens saw, which is not
        # what the caller asked for.
        if (
            _stored_digest(graph) == _inventory_digest(ingested)
            and graph.snapshot.parser_version == PARSER_VERSION
        ):
            # Skipped, but not unmeasured: the stored graph is the answer
            # those stages would have produced, so it can report the same
            # counts. Zero seconds and `skipped` are what say the work was
            # not redone; blanking the detail as well would make a cache hit
            # look like a failure to find anything.
            report(Stage.PARSED, 0.0, True, f"{len(graph.nodes):,} nodes")
            report(Stage.METRICS, 0.0, True)
            report(Stage.GRAPH_BUILT, 0.0, True, f"{len(graph.edges):,} relationships")
            _retain_only(store, existing_id)
            return PipelineResult(
                graph=graph, snapshot_id=existing_id, skipped=True, stages=stages
            )

    # Stage 2 — parsed.
    started = time.monotonic()
    graph = parse_ingested(ingested)
    report(
        Stage.PARSED,
        time.monotonic() - started,
        False,
        f"{len(graph.nodes):,} nodes",
    )

    # Stage 3 — metrics: the git-lite temporal pass (CP-1.5). Fact source is
    # git history, so it lives outside the parser (which only reads the AST).
    # One log read, two derived facts: per-file churn, and the co-change
    # coupling that only whole-commit file sets can reveal.
    started = time.monotonic()
    commits = read_log(ingested.root)
    apply_history(graph.nodes, histories_from_commits(commits))
    coupling, _ = co_change_edges(commits, graph.nodes)
    graph.edges.extend(coupling)
    author_nodes, authored_by = ownership(commits, graph.nodes)
    graph.nodes.extend(author_nodes)
    graph.edges.extend(authored_by)
    # TESTS reads the resolved IMPORTS edges, so it runs after parsing; it
    # needs no history, and is here only because this is where derived edges
    # are added rather than for any dependency on git.
    graph.edges.extend(link_tests(graph.nodes, graph.edges))
    report(
        Stage.METRICS,
        time.monotonic() - started,
        False,
        f"{len(commits):,} commits",
    )

    # Stage 4 — graph_built (persisted; a graph that only lives in RAM isn't built).
    started = time.monotonic()
    snapshot_id = store.save_graph(graph)
    report(
        Stage.GRAPH_BUILT,
        time.monotonic() - started,
        False,
        f"{len(graph.edges):,} relationships",
    )

    _retain_only(store, snapshot_id)
    return PipelineResult(graph=graph, snapshot_id=snapshot_id, skipped=False, stages=stages)


def _retain_only(store: GraphStore, snapshot_id: int) -> None:
    """Make `snapshot_id` the only stored graph, if that is the policy.

    Runs on both exits — the fresh analysis and the cache hit — so the
    invariant is restored by the next run rather than depending on every
    previous one having held it.

    Best-effort by design. The graph the caller asked for is already built
    and already saved; failing the whole analysis because the *previous*
    repository could not be tidied away would turn a housekeeping problem
    into a user-visible one, and the next run tries again anyway.
    """
    if not settings.KEEP_ONLY_LATEST_SNAPSHOT:
        return
    try:
        dropped = store.retain_only(snapshot_id)
    except Exception:  # noqa: BLE001 - see the docstring: never fatal
        logger.warning("could not drop previous snapshots", exc_info=True)
        return
    for stale in dropped:
        # The loaded-graph cache holds whole graphs — hundreds of MB on a
        # monorepo. Deleting the rows while the cache still answers for them
        # would leave the memory held and the API serving a graph that no
        # longer exists.
        cache.invalidate(stale)
    if dropped:
        logger.info("dropped %d previous snapshot(s): %s", len(dropped), dropped)


def _inventory_digest(ingested: IngestedRepo) -> str:
    """Digest of exactly what the parser would read, in every language it
    speaks. Keyed to PARSED_EXTENSIONS so adding a language automatically
    invalidates stale graphs that predate it."""
    lines = sorted(
        f"{f.path}:{f.content_hash}"
        for f in ingested.files
        if f.extension in PARSED_EXTENSIONS
    )
    return hashlib.sha256("\n".join(lines).encode()).hexdigest()


def _stored_digest(graph: KnowledgeGraph) -> str:
    """The same digest, recomputed from a stored graph's file nodes."""
    lines = sorted(
        f"{node.file_path}:{node.content_hash}"
        for node in graph.nodes
        if node.kind is NodeKind.FILE and node.file_path and node.content_hash
    )
    return hashlib.sha256("\n".join(lines).encode()).hexdigest()
