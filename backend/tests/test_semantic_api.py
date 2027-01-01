"""Semantic endpoints — the split between free facts and keyed prose.

Deterministic endpoints must work with no key; narrated ones must 503
cleanly without one and work end-to-end with the injected fake.
"""

from __future__ import annotations

import time
from collections.abc import Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import app.api.admission as admission
import app.api.routes as routes
import app.api.semantic_routes as semantic
from app.core import jobs
from app.core.config import settings
from app.core.graph_cache import cache as graph_cache
from app.graph.store import SQLiteGraphStore
from app.main import app
from app.semantic import CountingFakeLLM

BACKEND_DIR = Path(__file__).resolve().parent.parent
TINY_PYTHON = BACKEND_DIR / "fixtures" / "tiny_python" / "repo"


@pytest.fixture()
def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    monkeypatch.setenv("CODELENS_ALLOW_LOCAL_ANALYSIS", "1")
    store = SQLiteGraphStore(tmp_path / "api.db")
    monkeypatch.setattr(routes, "_STORE", store)
    # The lifespan opens a JobStore at SQLITE_PATH. Without this a test run
    # writes job rows into the real data volume, and jobs persisted by one
    # test are visible to the next through the registry's database fallback.
    monkeypatch.setattr(settings, "SQLITE_PATH", tmp_path / "jobs.db")
    graph_cache.clear()  # snapshot ids restart per test; never serve a stale graph
    semantic._INDEXES.clear()
    # Limits are per process, and the whole suite is one process behind one
    # client address — without this the sixth test to analyse anything would
    # be rate-limited by the fifth. The limits themselves are exercised
    # deliberately in test_limits.py.
    admission.reset()
    with TestClient(app) as test_client:
        yield test_client
    jobs.registry.drain()  # never close a store under a running job
    store.close()


@pytest.fixture()
def fake_llm(monkeypatch: pytest.MonkeyPatch) -> CountingFakeLLM:
    fake = CountingFakeLLM()
    monkeypatch.setattr(semantic, "get_llm", lambda: fake)
    return fake


def analyze_fixture(client: TestClient) -> int:
    """Analyze is asynchronous (returns a job id in ms); poll to completion."""
    accepted = client.post("/api/analyze", json={"source": str(TINY_PYTHON)})
    assert accepted.status_code == 202, accepted.text
    job_id = accepted.json()["job_id"]

    deadline = time.monotonic() + 10.0
    while time.monotonic() < deadline:
        status = client.get(f"/api/analyze/{job_id}")
        body = status.json()
        if body["status"] == "done":
            return body["snapshot_id"]
        if body["status"] == "error":
            raise AssertionError(f"analyze job failed: {body['error']}")
        time.sleep(0.02)
    raise AssertionError(f"analyze job {job_id} did not finish within 10s")


# ── deterministic: no key required, ever ──────────────────────────────────


def test_learning_path_needs_no_llm(client: TestClient) -> None:
    snapshot_id = analyze_fixture(client)
    response = client.get(f"/api/repos/{snapshot_id}/answers/learning_path")
    assert response.status_code == 200
    body = response.json()
    assert body["model"] is None  # deterministic by design
    assert body["evidence_ids"][0] == "function:main.main"  # the entrypoint leads


def test_concept_search_needs_no_llm(client: TestClient) -> None:
    snapshot_id = analyze_fixture(client)
    response = client.post(
        f"/api/repos/{snapshot_id}/search", json={"text": "area rectangle", "top": 5}
    )
    assert response.status_code == 200
    top_ids = [entry["node_id"] for entry in response.json()["ranked"]]
    assert any("area" in node_id or "Rectangle" in node_id for node_id in top_ids)


# ── narrated: honest 503 without a key ────────────────────────────────────


def test_narration_is_off_unless_switched_on(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The default, and the point of the gate.

    A key sitting in the environment must not by itself expose a public
    endpoint that spends it. `NARRATION_ENABLED` defaults to false, so this
    is what an unconfigured instance does — including one whose operator has
    a key set for their own use.
    """
    # Forced off rather than assumed off: this is a test of the gate, and
    # it must say the same thing on a machine whose operator has narration
    # switched on for their own use.
    monkeypatch.setattr(settings, "NARRATION_ENABLED", False)
    snapshot_id = analyze_fixture(client)
    response = client.post(f"/api/repos/{snapshot_id}/answers/project")

    assert response.status_code == 503
    assert "disabled" in response.json()["detail"].lower()


def test_narrated_answers_503_cleanly_without_key(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Narration on, provider absent — still an honest 503, not a crash.

    This test used to rely on the developer's machine having no API key —
    which stopped being true the moment one was added, and the suite went
    red for a reason that had nothing to do with the code. A test about the
    absence of configuration has to create that absence itself.
    """
    monkeypatch.setattr(settings, "NARRATION_ENABLED", True)
    for key in ("GROQ_API_KEY", "OPENROUTER_API_KEY", "ANTHROPIC_API_KEY"):
        monkeypatch.setattr(settings, key, None)
    monkeypatch.setattr(settings, "LLM_PROVIDER", "auto")

    snapshot_id = analyze_fixture(client)
    response = client.post(f"/api/repos/{snapshot_id}/answers/project")
    assert response.status_code == 503
    assert "ANTHROPIC_API_KEY" in response.json()["detail"]


def test_deterministic_answers_do_not_need_narration(client: TestClient) -> None:
    """The whole justification for defaulting narration off: with it disabled,
    every factual surface still works. If this test ever fails, the gate has
    started removing product rather than removing spend."""
    snapshot_id = analyze_fixture(client)

    assert client.get(f"/api/repos/{snapshot_id}/viewspec?zoom=2").status_code == 200
    assert client.get(f"/api/repos/{snapshot_id}/answers/learning_path").status_code == 200
    assert (
        client.post(f"/api/repos/{snapshot_id}/search", json={"text": "add"}).status_code == 200
    )
    assert (
        client.post(
            f"/api/repos/{snapshot_id}/query/blast_radius",
            json={"params": {"node_id": "function:calculator.add"}},
        ).status_code
        == 200
    )


def test_project_story_with_injected_model(
    client: TestClient, fake_llm: CountingFakeLLM
) -> None:
    snapshot_id = analyze_fixture(client)
    response = client.post(f"/api/repos/{snapshot_id}/answers/project")
    assert response.status_code == 200
    body = response.json()
    assert body["model"] == "fake-llm"
    assert body["evidence_ids"]
    assert fake_llm.calls == 1


def test_blast_story_carries_facts_alongside_prose(
    client: TestClient, fake_llm: CountingFakeLLM
) -> None:
    snapshot_id = analyze_fixture(client)
    response = client.post(
        f"/api/repos/{snapshot_id}/answers/blast_radius",
        json={"node_id": "function:calculator.add"},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["result"]["meta"]["total_affected"] == 5  # the facts ride along
    assert "function:main.main" in body["result"]["paths"]
    assert body["model"] == "fake-llm"


def test_blast_story_rejects_unknown_nodes_before_spending_tokens(
    client: TestClient, fake_llm: CountingFakeLLM
) -> None:
    snapshot_id = analyze_fixture(client)
    response = client.post(
        f"/api/repos/{snapshot_id}/answers/blast_radius",
        json={"node_id": "function:ghost.f"},
    )
    assert response.status_code == 400
    assert fake_llm.calls == 0  # the graph said no before the model was asked


# ── summarize: the cache surfaces over HTTP ───────────────────────────────


def test_summarize_pays_once_then_rides_the_cache(
    client: TestClient, fake_llm: CountingFakeLLM
) -> None:
    snapshot_id = analyze_fixture(client)

    first = client.post(f"/api/repos/{snapshot_id}/summarize", json={}).json()
    assert first["llm_calls"] > 0
    assert first["from_cache"] == 0

    second = client.post(f"/api/repos/{snapshot_id}/summarize", json={}).json()
    assert second["llm_calls"] == 0  # zero — the CP-3.2 gate, over HTTP
    assert second["from_cache"] == first["llm_calls"]


def test_summaries_become_searchable(client: TestClient, fake_llm: CountingFakeLLM) -> None:
    """After summarisation the index rebuilds and includes annotation text."""
    snapshot_id = analyze_fixture(client)
    client.post(f"/api/repos/{snapshot_id}/search", json={"text": "warm the index"})
    client.post(f"/api/repos/{snapshot_id}/summarize", json={})

    response = client.post(
        f"/api/repos/{snapshot_id}/search", json={"text": "fake summary", "top": 5}
    )
    assert response.status_code == 200
    assert response.json()["ranked"], "annotation vocabulary must be indexed"


def test_the_facts_carry_the_readme_opening_without_a_model(
    client: TestClient, tmp_path: Path
) -> None:
    """The overview has to say what a project is for even when narration is
    off, which is the default, so the answer cannot sit behind `get_llm`."""
    repo = tmp_path / "described"
    repo.mkdir()
    (repo / "main.py").write_text("def run() -> int:\n    return 1\n")
    (repo / "README.md").write_text(
        "# Described\n\nDescribed turns weather reports into packing lists.\n"
    )
    accepted = client.post("/api/analyze", json={"source": str(repo)})
    assert accepted.status_code == 202, accepted.text
    job_id = accepted.json()["job_id"]
    jobs.registry.drain()
    snapshot_id = client.get(f"/api/analyze/{job_id}").json()["snapshot_id"]

    facts = client.get(f"/api/repos/{snapshot_id}/facts").json()
    assert facts["readme_intro"] == ["Described turns weather reports into packing lists."]


def test_a_repository_without_a_readme_has_no_intro(client: TestClient) -> None:
    snapshot_id = analyze_fixture(client)
    facts = client.get(f"/api/repos/{snapshot_id}/facts").json()
    assert facts["has_readme"] is False
    assert facts["readme_intro"] == []
