"""The HTTP surface — thin routes, no logic (ARCHITECTURE.md: api/ is thin).

Every endpoint is a straight line to a system that already exists and is
already tested: pipeline, store, query registry, viewspec compiler. If a
route grows an if-tree, the logic belongs in the system it fronts.

Trust boundary (CP-1.1): the analyze endpoint accepts repository *URLs*.
Local paths reach the ingestion layer only when CODELENS_ALLOW_LOCAL_ANALYSIS
is set — a dev/dogfood switch, never a production default.

Analyze is asynchronous (app.core.jobs): POST kicks off the pipeline on a
background thread and returns a job id in milliseconds regardless of repo
size; the client polls GET .../analyze/{job_id}. A large monorepo can take
over a minute to clone and parse, and holding that open as one HTTP request
is fragile in a way no single timeout fixes — a reverse proxy, a browser, or
plain thread contention can each sever a long-lived request differently, so
the same root cause looks like a different bug every time. Returning fast,
always, removes the failure mode instead of chasing its symptoms.
"""

from __future__ import annotations

import logging
import os
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from app.api import admission
from app.core import jobs
from app.core.config import settings
from app.core.graph_cache import cache
from app.core.limits import reclaim_clone_cache
from app.core.pipeline import StageReport, UnreadableRepositoryError, run_pipeline
from app.graph.parse_coverage import parsed_file_count, unsupported_languages
from app.graph.store import SQLiteGraphStore
from app.ingestion import IngestionError, looks_like_remote
from app.ingestion.clone import normalize_repo_url
from app.queries import QueryError, registered_queries, run_query
from app.semantic.readme import readme_intro
from app.views.viewspec import compile_viewspec

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["CodeLens"])


@router.get("/health", tags=["System"])
async def api_health() -> dict[str, str]:
    """The same answer as `/health`, reachable from the browser.

    `/health` sits at the root, but the frontend only proxies `/api/*`, so
    from a browser the root was unreachable and there was no cheap way to
    ask "is the server there?". The client had to find out by sending the
    real request and watching it fail.

    That matters on a hibernating instance. Waking one takes up to a minute
    and the edge turns away repeated attempts with 429, so the first thing
    a visitor does is exactly the thing most likely to fail. With this, the
    client can knock first — on something with no database, no disk and no
    side effects, safe to retry as often as it takes — and only send the
    real request once somebody answers.
    """
    return {"status": "ok", "version": settings.VERSION}


def get_store() -> SQLiteGraphStore:
    """One store per process; the file is the durable thing."""
    global _STORE
    if _STORE is None:
        _STORE = SQLiteGraphStore(settings.SQLITE_PATH)
    return _STORE


_STORE: SQLiteGraphStore | None = None


class AnalyzeRequest(BaseModel):
    source: str = Field(min_length=1, description="https GitHub URL (owner/repo)")


class AnalyzeAccepted(BaseModel):
    job_id: str
    status: jobs.JobStatus = "pending"


class JobStatusResponse(BaseModel):
    job_id: str
    status: jobs.JobStatus
    stages: list[dict[str, Any]] = Field(default_factory=list)
    snapshot_id: int | None = None
    repo_url: str | None = None
    commit_sha: str | None = None
    skipped: bool | None = None
    nodes: int | None = None
    edges: int | None = None
    error: str | None = None


@router.post("/analyze", response_model=AnalyzeAccepted, status_code=202)
def analyze(request: AnalyzeRequest, http_request: Request) -> AnalyzeAccepted:
    """Validate and kick off analysis; return a job id immediately.

    Validation (the trust boundary, and a malformed URL) still happens
    synchronously here — those fail fast with a real 400, before any thread
    is spawned. Only the actual clone+parse+store work is backgrounded.
    """
    source: str | Path = request.source.strip()
    if not looks_like_remote(str(source)):
        if os.environ.get("CODELENS_ALLOW_LOCAL_ANALYSIS") != "1":
            raise HTTPException(
                status_code=400,
                detail="Only repository URLs are accepted (local analysis is disabled).",
            )
        source = Path(str(source))
    else:
        try:
            source = normalize_repo_url(str(source))
        except IngestionError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    # Asking twice for the same repository is one question, not two. Without
    # this, a double-click starts a second pipeline that races the first over
    # the same clone directory.
    already_running = jobs.registry.find_active(str(source))
    if already_running is not None:
        return AnalyzeAccepted(job_id=already_running.id, status=already_running.status)

    # Limits apply only past the dedupe check above. Asking twice for a repo
    # already being analysed is one question, and charging a client's quota
    # for the same answer twice would penalise exactly the double-click the
    # dedupe exists to absorb.
    #
    # Acquired here, released in the worker's `finally` — the work outlives
    # this request, so the context-manager form in admission.py cannot be used.
    release_slot = admission.acquire(http_request)

    job = jobs.registry.create(key=str(source))

    def work() -> None:
        def on_progress(report: StageReport) -> None:
            jobs.registry.append_stage(
                job.id,
                {
                    "stage": report.stage.value,
                    "seconds": round(report.seconds, 3),
                    "skipped": report.skipped,
                    "detail": report.detail,
                },
            )

        try:
            result = run_pipeline(
                source,
                get_store(),
                max_size_mb=settings.MAX_REPO_SIZE_MB,
                on_progress=on_progress,
            )
            jobs.registry.update(
                job.id,
                status="done",
                result={
                    "snapshot_id": result.snapshot_id,
                    "repo_url": result.graph.snapshot.repo_url,
                    "commit_sha": result.graph.snapshot.commit_sha,
                    "skipped": result.skipped,
                    "nodes": len(result.graph.nodes),
                    "edges": len(result.graph.edges),
                },
            )
        except (IngestionError, UnreadableRepositoryError) as exc:
            # Ingestion errors are written for the person who typed the URL —
            # "not a valid repository", "exceeded the size limit" — and are
            # safe and useful to return verbatim. An unreadable repository is
            # the same shape of answer: the request is understood and cannot
            # be satisfied, and the message names the languages that would
            # have worked. Both are the caller's business, not an incident.
            jobs.registry.update(job.id, status="error", error=str(exc))
        except Exception:
            # Everything else is an internal failure, and `str(exc)` on one of
            # those is whatever the raising library felt like saying: a
            # container path, a SQLite file location, a stack-shaped string.
            # The client gets a job id to quote; the detail goes to the log,
            # where the operator can read it and a stranger cannot.
            logger.exception("analysis job %s failed", job.id)
            jobs.registry.update(
                job.id,
                status="error",
                error=f"Analysis failed unexpectedly (job {job.id}).",
            )
        finally:
            # The slot must come back on *every* path. `run_in_background`
            # turns an exception into the job's error rather than a crash, so
            # a failure here is silent — and a silent leak of the one thing
            # limiting concurrency ends with a permanently "busy" service
            # that has nothing running.
            release_slot()
            _reclaim_clone_cache()

    # `release_slot` is idempotent (admission.acquire), so the timeout path
    # and the worker's own `finally` can both call it without the double
    # release silently raising the effective concurrency cap.
    jobs.registry.run_in_background(
        job.id,
        work,
        timeout_seconds=settings.ANALYSIS_TIMEOUT_SECONDS,
        on_timeout=release_slot,
    )
    return AnalyzeAccepted(job_id=job.id)


def _reclaim_clone_cache() -> None:
    """Keep the clone directory under its ceiling. Best-effort, never fatal.

    Runs after each analysis rather than on a timer: the cache only grows
    when an analysis adds to it, so that is exactly when it needs checking,
    and it keeps the whole mechanism free of a background scheduler.
    """
    # Storing one repository at a time means the working trees behind the
    # others are dead weight the moment their snapshot goes, and they are
    # the larger half of the footprint — click's graph is ~2 MB of SQLite
    # against ~30 MB of checkout. A ceiling of zero reclaims every tree no
    # running analysis is holding, rather than waiting for 4 GB to pile up.
    # Nothing reads a finished clone: `_root_for` re-acquires the tree when
    # a semantic route needs source, and `shallow_clone` deletes and
    # re-clones its destination regardless, so none of this is a cache hit
    # being thrown away.
    ceiling = 0 if settings.KEEP_ONLY_LATEST_SNAPSHOT else settings.MAX_CLONE_CACHE_MB
    try:
        removed = reclaim_clone_cache(
            settings.CLONE_DIR,
            ceiling,
            keep={Path(key).name for key in jobs.registry.active_keys()},
        )
        if removed:
            logger.info("reclaimed %d cached clone(s): %s", len(removed), ", ".join(removed))
    except OSError as exc:  # a full or read-only volume must not fail the job
        logger.warning("clone cache reclaim failed: %s", exc)


@router.get("/analyze/{job_id}", response_model=JobStatusResponse)
def analyze_status(job_id: str) -> JobStatusResponse:
    job = jobs.registry.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail=f"no job {job_id}")
    payload: dict[str, Any] = {"job_id": job.id, "status": job.status, "stages": job.stages}
    if job.status == "done" and job.result is not None:
        payload.update(job.result)
    if job.status in ("error", "interrupted"):
        # `interrupted` carries its explanation too. Without this the status
        # arrived with a null message and the client fell back to a generic
        # string, losing the one useful thing the server knew.
        payload["error"] = job.error
    return JobStatusResponse(**payload)


@router.get("/repos")
def list_repos() -> list[dict[str, Any]]:
    return get_store().list_snapshots()


@router.get("/repos/{snapshot_id}/facts")
def repo_facts(snapshot_id: int) -> dict[str, Any]:
    """Everything the overview page can state without asking a model.

    Separate from the narrated overview on purpose: narration needs a
    provider and can 503, and when it does the reader should still be told
    what was measured rather than shown an apology with nothing behind it.
    """
    graph = cache.graph(get_store(), snapshot_id)
    if graph is None:
        raise HTTPException(status_code=404, detail=f"no snapshot {snapshot_id}")
    snapshot = graph.snapshot
    return {
        "snapshot_id": snapshot_id,
        "repo_url": snapshot.repo_url,
        "commit_sha": snapshot.commit_sha,
        "analyzed_at": snapshot.analyzed_at,
        "primary_language": snapshot.primary_language,
        "languages": snapshot.languages,
        "file_count": snapshot.file_count,
        # Derived, not read off the snapshot: the stored field defaults to 0,
        # so every graph built before it existed would report that nothing
        # was read. See app/graph/parse_coverage.py.
        "parsed_file_count": parsed_file_count(graph.nodes),
        "unsupported_languages": unsupported_languages(snapshot),
        "has_readme": bool(snapshot.readme),
        # The project's own opening paragraphs, so the page can say what the
        # repository is for on an instance with no model. Derived here rather
        # than stored, so snapshots taken before this existed have it too.
        "readme_intro": readme_intro(snapshot.readme),
        "nodes": len(graph.nodes),
        "edges": len(graph.edges),
    }


@router.get("/repos/{snapshot_id}/viewspec")
def viewspec(snapshot_id: int, zoom: int = 2) -> dict[str, Any]:
    if zoom not in (1, 2, 3):
        raise HTTPException(status_code=400, detail=f"zoom must be 1, 2 or 3, got {zoom}")
    graph = cache.graph(get_store(), snapshot_id)
    if graph is None:
        raise HTTPException(status_code=404, detail=f"no snapshot {snapshot_id}")
    return cache.viewspec(
        snapshot_id, zoom, lambda: compile_viewspec(graph, zoom=zoom).model_dump()
    )


class QueryRequest(BaseModel):
    params: dict[str, Any] = Field(default_factory=dict)


@router.post("/repos/{snapshot_id}/query/{name}")
def query(snapshot_id: int, name: str, request: QueryRequest) -> dict[str, Any]:
    view = cache.view(get_store(), snapshot_id)
    if view is None:
        raise HTTPException(status_code=404, detail=f"no snapshot {snapshot_id}")
    try:
        result = run_query(name, view, **request.params)
    except QueryError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except TypeError as exc:  # wrong/missing params for the plan
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return result.model_dump()


@router.get("/repos/{snapshot_id}/explain")
def explain(snapshot_id: int, node_id: str) -> dict[str, Any]:
    """Everything needed to explain one file or folder: what it is, what it
    depends on, what depends on it, and the evidence for each claim.

    Deterministic — no API key, no tokens. Narration (CP-3.4) layers prose on
    top of this payload; it never replaces the facts.
    """
    graph = cache.graph(get_store(), snapshot_id)
    view = cache.view(get_store(), snapshot_id)
    if graph is None or view is None:
        raise HTTPException(status_code=404, detail=f"no snapshot {snapshot_id}")
    try:
        result = run_query("explain", view, node_id=node_id)
    except QueryError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    payload = result.model_dump()
    # The summary, when one exists, is the human sentence for this node.
    for annotation in graph.annotations:
        if annotation.node_id == node_id:
            payload["summary"] = {
                "text": annotation.summary,
                "derived_from": annotation.derived_from,
                "model": annotation.model,
            }
            break
    return payload


@router.get("/queries")
def queries() -> list[str]:
    return registered_queries()
