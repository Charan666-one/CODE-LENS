import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SNAPSHOT_PARAM, useGraphStore } from "./store";

/** Surviving a reload.
 *
 *  The bug these pin: the open repository lived only in this store, and the
 *  store is memory. A refresh — or a restored tab, or a shared link — threw
 *  it away and sent the reader back to the landing screen to pay for an
 *  analysis the server had already done, about 40 seconds for pallets/click
 *  against the ~800ms it costs to ask for the graph again. Worse, because
 *  the wait looked like a hang, refreshing was the natural thing to try, and
 *  refreshing is what restarted it.
 */

const SPEC = {
  nodes: [
    { id: "file:a.py", assembly_index: 0 },
    { id: "file:b.py", assembly_index: 4 },
  ],
  edges: [],
  meta: {},
};

const FACTS = { snapshot_id: 1, repo_url: "https://github.com/pallets/click" };

/** A fake address bar. The store writes through `window.history`, and the
 *  tests run in node, so this is the whole of the browser they need. */
function fakeWindow(href = "http://localhost:3000/") {
  const state = { href };
  vi.stubGlobal("window", {
    location: state,
    history: {
      replaceState: (_s: unknown, _t: string, url: string) => {
        state.href = url;
      },
    },
  });
  return state;
}

function serve(routes: Record<string, { status?: number; body?: unknown }>) {
  return vi.fn(async (url: string) => {
    for (const [fragment, reply] of Object.entries(routes)) {
      if (url.includes(fragment)) {
        const status = reply.status ?? 200;
        return {
          ok: status < 400,
          status,
          statusText: "Not Found",
          json: async () => reply.body ?? { detail: `no snapshot` },
        };
      }
    }
    throw new Error(`unstubbed fetch: ${url}`);
  });
}

beforeEach(() => {
  useGraphStore.getState().reset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("restore", () => {
  it("reopens a stored graph straight into the finished state", async () => {
    fakeWindow();
    vi.stubGlobal("fetch", serve({ "/facts": { body: FACTS }, "/viewspec": { body: SPEC } }));

    await expect(useGraphStore.getState().restore(1)).resolves.toBe(true);

    const s = useGraphStore.getState();
    expect(s.snapshotId).toBe(1);
    expect(s.repoUrl).toBe("https://github.com/pallets/click");
    // Straight to "exploring", fully revealed: the assembly animation is the
    // reward for watching an analysis, not a toll on every refresh.
    expect(s.phase).toBe("exploring");
    expect(s.maxAssemblyIndex).toBe(4);
    expect(s.revealIndex).toBe(4);
    expect(s.restoring).toBe(false);
  });

  it("writes the snapshot into the address bar so the next reload is cheap", async () => {
    const url = fakeWindow();
    vi.stubGlobal("fetch", serve({ "/facts": { body: FACTS }, "/viewspec": { body: SPEC } }));

    await useGraphStore.getState().restore(1);
    expect(new URL(url.href).searchParams.get(SNAPSHOT_PARAM)).toBe("1");
  });

  it("explains a graph the server has forgotten, and forgets it too", async () => {
    const url = fakeWindow("http://localhost:3000/?snapshot=999");
    vi.stubGlobal("fetch", serve({ "/facts": { status: 404 }, "/viewspec": { status: 404 } }));

    await expect(useGraphStore.getState().restore(999)).resolves.toBe(false);

    const s = useGraphStore.getState();
    expect(s.phase).toBe("idle");
    expect(s.restoring).toBe(false);
    expect(s.notice).toMatch(/no longer loaded/i);
    // The stale id must leave the URL, or every refresh retries a graph that
    // is never coming back and the reader is stuck on the same message.
    expect(new URL(url.href).searchParams.has(SNAPSHOT_PARAM)).toBe(false);
  });

  it("reports a real failure as itself, not as a forgotten graph", async () => {
    fakeWindow();
    vi.stubGlobal("fetch", serve({ "/facts": { status: 500 }, "/viewspec": { status: 500 } }));

    await useGraphStore.getState().restore(1);
    expect(useGraphStore.getState().notice).not.toMatch(/no longer loaded/i);
  });
});

describe("checkResumable", () => {
  it("offers the graph the server already holds", async () => {
    fakeWindow();
    const stored = { snapshot_id: 7, repo_url: "https://github.com/pallets/flask" };
    vi.stubGlobal("fetch", serve({ "/api/repos": { body: [stored] } }));

    await useGraphStore.getState().checkResumable();
    expect(useGraphStore.getState().resumable).toEqual(stored);
  });

  it("offers nothing when the server holds nothing", async () => {
    fakeWindow();
    vi.stubGlobal("fetch", serve({ "/api/repos": { body: [] } }));

    await useGraphStore.getState().checkResumable();
    expect(useGraphStore.getState().resumable).toBeNull();
  });

  it("stays silent when the server cannot be reached", async () => {
    fakeWindow();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );

    // An offer the reader never sees costs them nothing; a crash would.
    await expect(useGraphStore.getState().checkResumable()).resolves.toBeUndefined();
    expect(useGraphStore.getState().resumable).toBeNull();
    // Slower than the default budget on purpose: this call is also the knock
    // that wakes a hibernating instance, so it retries with real backoff
    // before concluding that nobody is home.
  }, 20_000);
});

describe("reset", () => {
  it("takes the snapshot out of the address bar", async () => {
    const url = fakeWindow();
    vi.stubGlobal("fetch", serve({ "/facts": { body: FACTS }, "/viewspec": { body: SPEC } }));

    await useGraphStore.getState().restore(1);
    expect(new URL(url.href).searchParams.has(SNAPSHOT_PARAM)).toBe(true);

    useGraphStore.getState().reset();
    // Otherwise "New repo" would be undone by the next refresh.
    expect(new URL(url.href).searchParams.has(SNAPSHOT_PARAM)).toBe(false);
  });
});
