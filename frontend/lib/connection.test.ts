import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { analyzeRepo, ensureAwake, fetchRepoFacts } from "./api";

/** The connection to the backend.
 *
 *  What these pin down is one failure the deployed app kept hitting. The
 *  backend hibernates after fifteen idle minutes. Waking it takes up to a
 *  minute, and the edge turns away repeated wake attempts with
 *  `429 hibernate-rate-limited`. The old client used bare fetch with no
 *  timeout and no retry, so the first request a visitor made — the one that
 *  had to do the waking — failed instantly, every time. The server was
 *  healthy throughout; nobody was waiting for it.
 *
 *  Proven by hand before these were written: one patient request with a
 *  long timeout woke the same instance that had just answered 429.
 */

/** Backoff waits are seconds long by design. Fire every timer at once so
 *  the suite measures behaviour rather than sitting through the delays. */
beforeEach(() => {
  const real = globalThis.setTimeout;
  vi.stubGlobal("setTimeout", (fn: () => void) => real(fn, 0));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const ok = (body: object = {}) => ({ ok: true, status: 200, json: async () => body });
const refuse = (status: number) => ({
  ok: false,
  status,
  statusText: `status ${status}`,
  json: async () => ({}),
});

describe("a server that is allowed to be asleep", () => {
  it("waits out the edge turning away a wake-up, then succeeds", async () => {
    // Exactly what Render answers while a free instance is hibernating.
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(refuse(429))
      .mockResolvedValueOnce(refuse(429))
      .mockResolvedValueOnce(ok({ snapshot_id: 1, repo_url: "r" }));
    vi.stubGlobal("fetch", fetcher);

    await expect(fetchRepoFacts(1)).resolves.toMatchObject({ snapshot_id: 1 });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("retries a connection that never opened", async () => {
    const fetcher = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(ok({ snapshot_id: 2, repo_url: "r" }));
    vi.stubGlobal("fetch", fetcher);

    await expect(fetchRepoFacts(2)).resolves.toMatchObject({ snapshot_id: 2 });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("does not repeat a request the server answered on purpose", async () => {
    // A 500 was produced by the application, having read the request.
    // Sending it again reproduces the bug and wastes the reader's time.
    const fetcher = vi.fn().mockResolvedValue(refuse(500));
    vi.stubGlobal("fetch", fetcher);

    await expect(fetchRepoFacts(1)).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("reports an unreachable server as unreachable, not as a server error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    // Status 0 is not one a server can send, so "never arrived" can never be
    // confused with "said no".
    await expect(fetchRepoFacts(1)).rejects.toMatchObject({ status: 0 });
  });
});

describe("knocking before asking", () => {
  it("stays quiet when the server is already up", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(ok({ status: "ok" })));
    const onWaking = vi.fn();

    await ensureAwake(onWaking);

    // A warm server must cost nothing and say nothing: claiming to be waking
    // a server that is already awake is the guess this replaced.
    expect(onWaking).not.toHaveBeenCalled();
  });

  it("says it is waking the server, and keeps knocking", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(refuse(429))
      .mockResolvedValueOnce(refuse(503))
      .mockResolvedValueOnce(ok({ status: "ok" }));
    vi.stubGlobal("fetch", fetcher);
    const onWaking = vi.fn();

    await ensureAwake(onWaking);

    expect(onWaking).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls.every(([url]) => url === "/api/health")).toBe(true);
  });
});

describe("a backend older than this client", () => {
  it("treats a missing health endpoint as a server that is awake", async () => {
    // The endpoint ships with this client but deploys separately. For the
    // minutes between the two deploys — and for as long as they ever drift —
    // the live site runs this client against a server without it.
    const fetcher = vi.fn().mockResolvedValue(refuse(404));
    vi.stubGlobal("fetch", fetcher);
    const onWaking = vi.fn();

    await expect(ensureAwake(onWaking)).resolves.toBeUndefined();
    // One knock, answered. Nothing to wait for and nothing to announce.
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(onWaking).not.toHaveBeenCalled();
  });

  it("still analyses against a backend with no health endpoint", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.startsWith("/api/health")) return refuse(404);
        if (url === "/api/analyze") return ok({ job_id: "j1" });
        return ok({ job_id: "j1", status: "done", stages: [], snapshot_id: 3 });
      }),
    );

    await expect(analyzeRepo("https://github.com/pallets/click")).resolves.toMatchObject(
      { snapshot_id: 3 },
    );
  }, 20_000);
});

/** Routes by URL: health, the POST, then one reply per poll. */
function pipeline(polls: object[], onPost?: () => void) {
  let poll = -1;
  return vi.fn(async (url: string) => {
    if (url.startsWith("/api/health")) return ok({ status: "ok" });
    if (url === "/api/analyze") {
      onPost?.();
      return ok({ job_id: "j1" });
    }
    poll += 1;
    const reply = polls[Math.min(poll, polls.length - 1)];
    if (reply instanceof Error) throw reply;
    return reply;
  });
}

const job = (status: string, extra: object = {}) =>
  ok({ job_id: "j1", status, stages: [], ...extra });

describe("an analysis in flight", () => {
  it("survives polls that fail while the server keeps working", async () => {
    // The job belongs to the server. A poll that fails says nothing about
    // whether the work is still running, and aborting on the first one threw
    // away analyses that went on to finish perfectly well.
    vi.stubGlobal(
      "fetch",
      pipeline([
        job("running"),
        new TypeError("Failed to fetch"),
        new TypeError("Failed to fetch"),
        job("running"),
        job("done", { snapshot_id: 7, repo_url: "r" }),
      ]),
    );

    await expect(analyzeRepo("https://github.com/pallets/click")).resolves.toMatchObject(
      { snapshot_id: 7 },
    );
  }, 20_000);

  it("gives up once the server has stopped answering altogether", async () => {
    vi.stubGlobal("fetch", pipeline([new TypeError("Failed to fetch")]));

    await expect(analyzeRepo("https://github.com/pallets/click")).rejects.toThrow();
  }, 30_000);

  it("explains a job the server has forgotten", async () => {
    vi.stubGlobal("fetch", pipeline([job("running"), refuse(404)]));

    await expect(analyzeRepo("https://github.com/pallets/click")).rejects.toThrow(
      /server restarted/i,
    );
  }, 20_000);

  it("never sends the same analysis twice when the network drops", async () => {
    // A POST that times out is ambiguous: the server may already be cloning.
    // Repeating it would clone again, against a two-at-a-time limit and a
    // rate limit the reader shares with everyone else.
    let posts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.startsWith("/api/health")) return ok({ status: "ok" });
        posts += 1;
        throw new TypeError("Failed to fetch");
      }),
    );

    await expect(analyzeRepo("https://github.com/pallets/click")).rejects.toThrow();
    expect(posts).toBe(1);
  }, 20_000);
});
