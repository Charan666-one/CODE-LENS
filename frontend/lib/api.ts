import type {
  AnalyzeResponse,
  NarratedAnswer,
  RepoFacts,
  BlastResult,
  Explanation,
  QueryResult,
  StoredRepo,
  ViewSpec,
} from "./types";

/** Thin fetchers. Components never call fetch directly — they read the
 *  store, and the store calls these. */

/** An error that remembers which status produced it. The message alone
 *  cannot be told apart — "no snapshot 7" is a sentence, not a condition —
 *  and a 404 now means something specific and recoverable: the snapshot was
 *  replaced when another repository was analysed. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function expectOk(response: Response): Promise<Response> {
  if (!response.ok) {
    let detail = response.statusText;
    try {
      const body = await response.json();
      if (typeof body.detail === "string") detail = body.detail;
    } catch {
      /* keep statusText */
    }
    throw new ApiError(detail, response.status);
  }
  return response;
}

/* ── the connection ──────────────────────────────────────────────────── */

/** Statuses worth trying again.
 *
 *  Every one of these means "the request never reached the application, or
 *  the application was not ready for it yet". 429 is the edge turning away
 *  an attempt to wake a hibernating instance; 502/503/504 are a gateway
 *  answering while nothing is listening behind it; 408/425 are the request
 *  timing out in transit.
 *
 *  500 is deliberately absent. That one the application produced on
 *  purpose, having read the request — sending it again just reproduces the
 *  bug, more slowly. */
const RETRYABLE = new Set([408, 425, 429, 502, 503, 504]);

const ATTEMPT_TIMEOUT_MS = 30_000;
/** One attempt at waking a sleeping instance. Render quotes up to a minute
 *  for a free container to boot; this allows for that plus the request. */
const WAKE_TIMEOUT_MS = 80_000;
/** Narration and a cold graph walk are both legitimately slow. */
const SLOW_TIMEOUT_MS = 90_000;
const RETRY_BASE_MS = 900;
const RETRY_CEILING_MS = 8_000;

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

function backoff(attempt: number): number {
  const flat = Math.min(RETRY_CEILING_MS, RETRY_BASE_MS * 2 ** attempt);
  // Jittered, so two tabs waking the same sleeping server do not retry in
  // lockstep and trip the very rate limit they are both waiting out.
  return Math.round(flat * (0.7 + Math.random() * 0.6));
}

/** Status 0 means the answer never arrived: refused, aborted, or offline.
 *  It is not a status the server can send, so it cannot be confused with
 *  one, and callers can tell "unreachable" from "said no". */
function unreachable(cause: unknown): ApiError {
  const aborted = cause instanceof DOMException && cause.name === "AbortError";
  return new ApiError(
    aborted
      ? "The server did not answer in time. It may still be starting up."
      : "Could not reach the server.",
    0,
  );
}

interface RequestOptions {
  attempts?: number;
  timeoutMs?: number;
  /** Off for requests that change something. A timeout is ambiguous — the
   *  server may have acted before the answer was lost — and repeating one
   *  of those would act twice. */
  retryNetwork?: boolean;
}

/** fetch, for a server that is allowed to be asleep.
 *
 *  Every call in this file goes through here. The old client used bare
 *  fetch with no timeout and no retry, so a single 429 from the edge, or
 *  one cold start, failed the whole operation instantly — which is exactly
 *  what a visitor meets first, because the first request after fifteen idle
 *  minutes is the one that has to wake the container. */
async function request(
  path: string,
  init: RequestInit = {},
  { attempts = 4, timeoutMs = ATTEMPT_TIMEOUT_MS, retryNetwork = true }: RequestOptions = {},
): Promise<Response> {
  let last: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) await sleep(backoff(attempt - 1));
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
      const response = await fetch(path, {
        ...init,
        cache: "no-store",
        signal: abort.signal,
      });
      if (response.ok) return response;
      if (!RETRYABLE.has(response.status)) return expectOk(response);
      if (attempt === attempts - 1) return expectOk(response);
      last = new ApiError(response.statusText, response.status);
    } catch (problem) {
      if (!retryNetwork || attempt === attempts - 1) throw unreachable(problem);
      last = problem;
    } finally {
      clearTimeout(timer);
    }
  }
  throw unreachable(last);
}

/** Did the server answer at all?
 *
 *  Any HTTP status means a process read the request and replied, which is
 *  the whole question a knock asks. 404 in particular means awake: a
 *  backend deployed before `/api/health` existed answers exactly that, and
 *  treating it as "asleep" would make the client refuse to talk to a server
 *  that is running perfectly well.
 *
 *  That is not hypothetical. This client and that endpoint ship in one
 *  commit but deploy as two — a frontend on Vercel, a backend on Render —
 *  and for the minutes between, the live site runs the new client against
 *  the old server. Requiring the endpoint would have broken analysis
 *  outright for that window, and for as long as the two ever drift.
 *
 *  Only silence counts as asleep: a connection that never opened, a request
 *  that timed out, 429 from the edge declining to wake the container, or a
 *  gateway answering 5xx on its behalf. */
function answered(problem: unknown): boolean {
  if (!(problem instanceof ApiError)) return false;
  if (problem.status === 0 || problem.status === 429) return false;
  return problem.status < 500;
}

/** Get the server breathing before asking it for anything real.
 *
 *  Health costs nothing and changes nothing, so it can be retried as often
 *  as it takes. Knocking here means the request that follows meets a warm
 *  server — which matters most for POST /analyze, because retrying a POST
 *  that may already have started an analysis would start a second one.
 *
 *  The first knock is short on purpose: when the server is already up this
 *  adds a few dozen milliseconds, and `onWaking` never fires. */
export async function ensureAwake(onWaking?: () => void): Promise<void> {
  try {
    await request("/api/health", {}, { attempts: 1, timeoutMs: 4_000 });
    return;
  } catch (problem) {
    if (answered(problem)) return;
    onWaking?.();
  }
  try {
    await request("/api/health", {}, { attempts: 5, timeoutMs: WAKE_TIMEOUT_MS });
  } catch (problem) {
    if (!answered(problem)) throw problem;
  }
}

/** How many polls in a row may fail before the analysis is given up on.
 *
 *  The job belongs to the server, not to this page: a poll that fails says
 *  nothing about whether the work is still running. Aborting on the first
 *  one threw away analyses that went on to finish perfectly well. */
const POLL_FAILURES_TOLERATED = 5;

interface JobStatus {
  job_id: string;
  /** `interrupted` is what a server restart leaves behind. It is separate
   *  from `error` because nothing went wrong with the analysis — the process
   *  running it stopped existing — and "try again" is the right advice
   *  rather than "something failed". */
  status: "pending" | "running" | "done" | "error" | "interrupted";
  error?: string;
}

/** Polling, backed off.
 *
 *  A flat 800ms is right for the first few seconds, when clone and parse
 *  land quickly and the reader is watching for the first sign of life. It is
 *  wasteful for the rest: the git-history stage alone runs ~30 seconds on
 *  pallets/click, during which a flat interval asks "done yet?" about forty
 *  times and is told "no" every time. A 45-second analysis cost ~56 round
 *  trips, each one a serverless invocation on the way to a free instance
 *  that has better things to do.
 *
 *  Easing to a 2s ceiling cuts that to ~27 without changing what the reader
 *  sees: stages take seconds each, so noticing one up to 2s late is inside
 *  the noise, and the ceiling bounds how late the finish can be noticed. */
const ANALYZE_POLL_FIRST_MS = 800;
const ANALYZE_POLL_MAX_MS = 2_000;
const ANALYZE_POLL_GROWTH = 1.3;

/** Analyze returns a job id in milliseconds, always — a large monorepo can
 *  legitimately take a minute or more to clone and parse, and holding that
 *  open as one HTTP request is exactly what broke: Next's rewrite proxy
 *  aborts at 30s by default, and other layers between here and the server
 *  have their own limits. Polling this trivial status endpoint has no such
 *  ceiling, so repo size no longer decides whether analysis works. */
/** Poll the job until it lands, reporting each stage the moment the server
 *  says it finished.
 *
 *  The server has always sent the completed-stage list on every poll; this
 *  client used to read it only on the last one and throw away every earlier
 *  copy. The visible result was that a 41-second analysis of pallets/click
 *  sat on "Contacting the pipeline…" for 40 of those seconds and then
 *  replayed what had already happened — the app looked hung for the whole
 *  time it was working, and the bigger the repository the longer the lie.
 *
 *  `onStages` is called with the completed stages so far, never with a
 *  prediction; the overlay decides how to draw them. */
export async function analyzeRepo(
  source: string,
  onStages?: (stages: AnalyzeResponse["stages"]) => void,
  onWaking?: () => void,
): Promise<AnalyzeResponse> {
  await ensureAwake(onWaking);

  // Not retried on a timeout: by then the server may already be cloning,
  // and a second POST would clone again. `ensureAwake` is what makes that
  // safe to forgo — the server is known to be up a moment before this.
  const accepted = await request(
    "/api/analyze",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source }),
    },
    { attempts: 3, retryNetwork: false },
  );
  const { job_id: jobId } = (await accepted.json()) as JobStatus;

  let wait = ANALYZE_POLL_FIRST_MS;
  let missed = 0;
  for (;;) {
    let body: JobStatus & Partial<AnalyzeResponse>;
    try {
      const response = await request(
        `/api/analyze/${jobId}`,
        {},
        { attempts: 2, timeoutMs: 20_000 },
      );
      body = (await response.json()) as JobStatus & Partial<AnalyzeResponse>;
      missed = 0;
    } catch (problem) {
      // A job the server has never heard of is gone for good — it died with
      // the process that held it — so there is nothing left to wait for.
      if (problem instanceof ApiError && problem.status === 404) {
        throw new Error(
          "The server restarted during this analysis. Please try again.",
        );
      }
      missed += 1;
      if (missed > POLL_FAILURES_TOLERATED) throw problem;
      await sleep(wait);
      wait = Math.min(ANALYZE_POLL_MAX_MS, Math.round(wait * ANALYZE_POLL_GROWTH));
      continue;
    }

    if (body.stages?.length) onStages?.(body.stages);
    if (body.status === "done") return body as AnalyzeResponse;
    if (body.status === "error") throw new Error(body.error ?? "Analysis failed.");
    if (body.status === "interrupted") {
      // Terminal, and it must be handled explicitly: without this branch the
      // loop polls a job that will never progress, forever.
      throw new Error(
        body.error ?? "The server restarted during this analysis. Please try again.",
      );
    }
    await sleep(wait);
    wait = Math.min(ANALYZE_POLL_MAX_MS, Math.round(wait * ANALYZE_POLL_GROWTH));
  }
}

export async function fetchViewSpec(
  snapshotId: number,
  zoom: number,
): Promise<ViewSpec> {
  const response = await request(
    `/api/repos/${snapshotId}/viewspec?zoom=${zoom}`,
  );
  return response.json();
}

export async function fetchExplanation(
  snapshotId: number,
  nodeId: string,
): Promise<Explanation> {
  const response = await request(
    `/api/repos/${snapshotId}/explain?node_id=${encodeURIComponent(nodeId)}`,
    {},
    { timeoutMs: SLOW_TIMEOUT_MS },
  );
  return response.json();
}

/** Run any registered query plan.
 *
 *  The backend registry holds eleven plans and this file used to reach three,
 *  so `risk`, `centrality`, `dependencies`, `entrypoints`, `modules`,
 *  `hidden_coupling`, `untested_hubs`, `bus_factor` and `endpoints` all
 *  worked, were tested, and could not be seen. One generic caller is the whole
 *  fix: the endpoint has always been generic
 *  (`POST /repos/{id}/query/{name}`) — only the client was not.
 *
 *  Registering a plan on the backend now makes it reachable here with no
 *  frontend change, which is the property the registry was designed for.
 */
export async function runQuery<T = QueryResult>(
  snapshotId: number,
  name: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  // POST by shape, a read by effect: a query plan computes over a stored
  // graph and writes nothing, so repeating one is free.
  const response = await request(
    `/api/repos/${snapshotId}/query/${name}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ params }),
    },
    { timeoutMs: SLOW_TIMEOUT_MS },
  );
  return response.json();
}

export function fetchBlastRadius(
  snapshotId: number,
  nodeId: string,
): Promise<BlastResult> {
  return runQuery<BlastResult>(snapshotId, "blast_radius", { node_id: nodeId });
}

/** Concept search — deterministic, no API key, already on the backend. */
export async function searchRepo(
  snapshotId: number,
  text: string,
  top = 12,
): Promise<QueryResult> {
  const response = await request(`/api/repos/${snapshotId}/search`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, top }),
  });
  return response.json();
}

/** Measured facts about one analysed repository. Never needs a model. */
export async function fetchRepoFacts(snapshotId: number): Promise<RepoFacts> {
  const response = await request(`/api/repos/${snapshotId}/facts`);
  return response.json();
}

/** Where to start reading, ordered by the graph. Never needs a model. */
export async function fetchLearningPath(snapshotId: number): Promise<NarratedAnswer> {
  const response = await request(`/api/repos/${snapshotId}/answers/learning_path`);
  return response.json();
}

/** The project explained: its README read against its own graph.
 *
 *  Needs a configured provider, and says so rather than failing blankly —
 *  a 503 here means the instance has no model, never that the repository
 *  could not be read.
 *
 *  Asked once. 503 is the settled answer of an instance with narration off,
 *  which is the default, and retrying it with backoff only kept the reader
 *  looking at a loading line. Call it after something else has answered, so
 *  a sleeping server is not mistaken for a missing model.
 */
export async function fetchOverview(snapshotId: number): Promise<NarratedAnswer> {
  const response = await request(
    `/api/repos/${snapshotId}/answers/overview`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    },
    { attempts: 1, timeoutMs: SLOW_TIMEOUT_MS },
  );
  return response.json();
}

/** What the server already holds, if anything.
 *
 *  Called on arrival rather than on demand, for two reasons. It is how the
 *  landing screen can offer to reopen a repository instead of re-analysing
 *  one it already has — 150ms against 40 seconds. And on a sleeping free
 *  instance it is the request that starts the wake-up, so the server is
 *  coming back while the reader is still typing rather than afterwards. */
export async function listRepos(): Promise<StoredRepo[]> {
  const response = await request("/api/repos");
  return response.json();
}
