import { afterEach, describe, expect, it, vi } from "vitest";

import { analyzeRepo } from "./api";
import { useGraphStore } from "./store";

/** Live pipeline progress.
 *
 *  The bug these pin: the server reports every finished stage on every poll,
 *  and the client used to read that list only on the final reply. A
 *  41-second analysis of pallets/click therefore showed one unchanging line,
 *  "Contacting the pipeline…", for 40 of those seconds — the app looked hung
 *  for almost exactly as long as it was working, and worse the larger the
 *  repository, which is the case it exists for.
 */

/** The shape of one poll reply, trimmed to what the client reads. */
function reply(status: string, stages: string[], extra: object = {}) {
  return {
    ok: true,
    json: async () => ({
      job_id: "j1",
      status,
      stages: stages.map((stage) => ({
        stage,
        seconds: 1,
        skipped: false,
        detail: `${stage} detail`,
      })),
      ...extra,
    }),
  };
}

/** The health knock, then POST /api/analyze, then one reply per poll.
 *
 *  Routed by URL rather than by call order, because the client is free to
 *  change how many requests it makes before the first poll — it gained the
 *  health knock exactly that way — and a test that counts calls would have
 *  to be rewritten every time it does. */
function serve(replies: object[]) {
  let poll = -1;
  return vi.fn(async (url: string) => {
    if (url.startsWith("/api/health")) {
      return { ok: true, json: async () => ({ status: "ok" }) };
    }
    if (url === "/api/analyze") {
      return { ok: true, json: async () => ({ job_id: "j1" }) };
    }
    poll += 1;
    return replies[Math.min(poll, replies.length - 1)];
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("analyzeRepo", () => {
  it("reports each stage as it lands, not once at the end", async () => {
    vi.stubGlobal(
      "fetch",
      serve([
        reply("running", ["cloned"]),
        reply("running", ["cloned", "parsed"]),
        reply("running", ["cloned", "parsed", "metrics"]),
        reply("done", ["cloned", "parsed", "metrics", "graph_built"], {
          snapshot_id: 1,
          repo_url: "https://github.com/pallets/click",
        }),
      ]),
    );

    const seen: number[] = [];
    const result = await analyzeRepo("https://github.com/pallets/click", (stages) =>
      seen.push(stages.length),
    );

    // Growing, and reported *before* the job finished: a single trailing
    // callback would be [4] and would still satisfy a laxer assertion.
    expect(seen).toEqual([1, 2, 3, 4]);
    expect(result.snapshot_id).toBe(1);
  }, 20_000);

  it("works without a progress callback", async () => {
    vi.stubGlobal("fetch", serve([reply("done", ["cloned"], { snapshot_id: 2 })]));
    await expect(analyzeRepo("https://github.com/pallets/click")).resolves.toMatchObject({
      snapshot_id: 2,
    });
  }, 20_000);

  it("still throws on a failed job", async () => {
    vi.stubGlobal(
      "fetch",
      serve([{ ok: true, json: async () => ({ status: "error", error: "clone failed" }) }]),
    );
    await expect(analyzeRepo("https://github.com/x/y")).rejects.toThrow("clone failed");
  }, 20_000);
});

describe("polling cost", () => {
  it("eases off instead of asking twice a second forever", async () => {
    // Recorded rather than waited out: the delays the loop *asks* for are
    // the thing under test, and running them for real would make this test
    // take as long as the analysis it stands in for.
    const asked: number[] = [];
    const real = globalThis.setTimeout;
    vi.stubGlobal("setTimeout", (fn: () => void, ms?: number) => {
      // Only the waits between polls. Each request also arms an abort timer
      // for its own timeout, and those are seconds long by design — mixing
      // them in would measure the deadline, not the cadence.
      if (typeof ms === "number" && ms < 4_000) asked.push(ms);
      return real(fn, 0);
    });
    vi.stubGlobal(
      "fetch",
      serve([
        ...Array.from({ length: 8 }, () => reply("running", ["cloned"])),
        reply("done", ["cloned"], { snapshot_id: 1 }),
      ]),
    );

    await analyzeRepo("https://github.com/pallets/click");

    expect(asked.length).toBeGreaterThan(3);
    // Strictly growing until it reaches the ceiling, and never past it.
    expect(Math.max(...asked)).toBeLessThanOrEqual(2000);
    expect(asked[1]).toBeGreaterThan(asked[0]);
    // The flat 800ms this replaces would have summed to 800 * n.
    const flat = 800 * asked.length;
    expect(asked.reduce((a, b) => a + b, 0)).toBeGreaterThan(flat);
  }, 20_000);
});

describe("the store while a job runs", () => {
  it("shows every arrived stage and knows the job is unfinished", async () => {
    vi.stubGlobal(
      "fetch",
      serve([
        reply("running", ["cloned"]),
        reply("done", ["cloned", "parsed"], {
          snapshot_id: 1,
          repo_url: "https://github.com/pallets/click",
        }),
      ]),
    );

    const midFlight: { shown: number; running: boolean }[] = [];
    const stop = useGraphStore.subscribe((s) => {
      if (s.phase === "understanding") {
        midFlight.push({ shown: s.stagesShown, running: s.jobRunning });
      }
    });

    // fetchViewSpec will reject (not stubbed); the progress is what matters,
    // and analyze() turns a failure into an error state rather than throwing.
    await useGraphStore.getState().analyze("https://github.com/pallets/click");
    stop();

    // Caught up as it goes: a stage is shown the moment it is known, because
    // the server only names a stage it has finished.
    expect(midFlight.some((s) => s.shown === 1 && s.running)).toBe(true);
    // And the job was never reported finished while it was still running.
    expect(midFlight.every((s) => s.shown <= 2)).toBe(true);
    expect(useGraphStore.getState().jobRunning).toBe(false);
  }, 20_000);
});
