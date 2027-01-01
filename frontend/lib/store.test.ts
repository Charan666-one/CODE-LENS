import { describe, expect, it } from "vitest";

import { useGraphStore } from "./store";

/** Captured before any test mutates the store, so it is the real initial
 *  state rather than a second copy of it written by hand. */
const INITIAL = useGraphStore.getState();

/** Preferences, not repository state: how this reader likes to look at
 *  repositories, which surviving a reset is the point rather than a leak.
 *  Anything NOT listed here has to come back to its initial value. */
const PREFERENCES = new Set(["dimension", "zoom"]);

function repositoryKeys(): string[] {
  return Object.entries(INITIAL)
    .filter(([key, value]) => typeof value !== "function" && !PREFERENCES.has(key))
    .map(([key]) => key);
}

/** Enough of a loaded repository to tell a real reset from a partial one. */
function loadARepository() {
  useGraphStore.setState({
    phase: "exploring",
    snapshotId: 7,
    repoUrl: "https://github.com/pallets/click",
    stages: [{ stage: "cloned", seconds: 3, skipped: false, detail: "91 of 177 files" }],
    stagesShown: 1,
    spec: { nodes: [], edges: [], meta: {} } as never,
    maxAssemblyIndex: 42,
    revealIndex: 42,
    selectedId: "file:core.py",
    blast: { nodes: [], maxDistance: 0 } as never,
    rippleFor: "file:core.py",
    rippleFront: 2,
    maxRippleDistance: 4,
    rippleEndpoints: [{ id: "file:utils.py" }] as never,
    explanation: { summary: "x" } as never,
    explaining: "file:core.py",
    explainError: "nope",
    detailOpen: true,
    paletteOpen: true,
    guideOpen: true,
    pendingFocus: "file:utils.py",
    overlay: { query: "cycles", label: "", nodeIds: [], groups: [], detail: "", count: 0 },
    overlayError: "nope",
    error: "nope",
    notice: "nope",
  });
}

describe("reset", () => {
  it("returns every repository field to the start", () => {
    loadARepository();
    useGraphStore.getState().reset();
    const after = useGraphStore.getState();

    // Field by field rather than one deep-equal on the whole object: when
    // this fails it should name the field somebody added to the store and
    // forgot to clear, not print two 30-key objects side by side.
    for (const key of repositoryKeys()) {
      expect({ [key]: after[key as keyof typeof after] }).toEqual({
        [key]: INITIAL[key as keyof typeof INITIAL],
      });
    }
  });

  it("leaves the reader's own preferences alone", () => {
    useGraphStore.setState({ dimension: "3d", zoom: 3 });
    useGraphStore.getState().reset();

    // Picking 3D and reading at L3 says something about the person, not
    // about the repository they happened to be looking at when they chose.
    expect(useGraphStore.getState().dimension).toBe("3d");
    expect(useGraphStore.getState().zoom).toBe(3);
  });

  it("covers the whole store, so a new field cannot slip past unnoticed", () => {
    // Guards the guard: if `repositoryKeys` ever returns nothing — a rename,
    // a refactor to nested state — the test above would pass vacuously.
    const keys = repositoryKeys();
    expect(keys).toContain("snapshotId");
    expect(keys).toContain("spec");
    expect(keys.length).toBeGreaterThan(15);
  });
});
