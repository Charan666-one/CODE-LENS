"use client";

import Link from "next/link";
import { useEffect } from "react";
import SearchBar from "@/components/SearchBar";
import { STAGE_COPY, impactCounts } from "@/lib/impact";
import { DIMENSION_KEY, useGraphStore } from "@/lib/store";

/** The top bar and the one-line readout at the bottom. Nothing else.
 *
 *  The node card that used to live here moved into the inspector — two panels
 *  describing the same node is one more than the screen can spare, and the
 *  card was competing with the graph for the right-hand edge.
 */
const LEVEL_NAMES = ["Architecture", "Modules", "Symbols"];

const DIMENSIONS = [
  { id: "2d" as const, label: "2D", hint: "The flat map" },
  { id: "3d" as const, label: "3D", hint: "Height is depth in the import stack" },
];

export default function HUD() {
  const phase = useGraphStore((s) => s.phase);
  const zoom = useGraphStore((s) => s.zoom);
  const setZoom = useGraphStore((s) => s.setZoom);
  const spec = useGraphStore((s) => s.spec);
  const repoUrl = useGraphStore((s) => s.repoUrl);
  const selectedId = useGraphStore((s) => s.selectedId);
  const explanation = useGraphStore((s) => s.explanation);
  const blast = useGraphStore((s) => s.blast);
  const rippleFor = useGraphStore((s) => s.rippleFor);
  const overlay = useGraphStore((s) => s.overlay);
  const clearOverlay = useGraphStore((s) => s.clearOverlay);
  const setPalette = useGraphStore((s) => s.setPalette);
  const reset = useGraphStore((s) => s.reset);
  const setGuide = useGraphStore((s) => s.setGuide);
  const rippleFront = useGraphStore((s) => s.rippleFront);
  const rippleEndpoints = useGraphStore((s) => s.rippleEndpoints);
  const dimension = useGraphStore((s) => s.dimension);
  const setDimension = useGraphStore((s) => s.setDimension);
  const notice = useGraphStore((s) => s.notice);
  const snapshotId = useGraphStore((s) => s.snapshotId);

  // Only worth saying when there is code the parser could not reach; the
  // README and the lockfiles are skipped by design and are not a gap.
  const meta = spec?.meta as
    | {
        files_read?: number;
        files_found?: number;
        unsupported_languages?: Record<string, number>;
      }
    | undefined;
  const unsupported = Object.entries(meta?.unsupported_languages ?? {});
  const gap =
    unsupported.length > 0 && meta?.files_read !== undefined
      ? {
          read: meta.files_read,
          found: meta.files_found ?? 0,
          unread: unsupported
            .map(([language, count]) => `${language} (${count})`)
            .join(", "),
        }
      : null;
  const clearNotice = useGraphStore((s) => s.clearNotice);

  // Restore the reader's last choice here rather than in the store, because
  // this bar is rendered on the server: a stored value read at module scope
  // would make the first client render disagree with the server's.
  useEffect(() => {
    try {
      if (window.localStorage.getItem(DIMENSION_KEY) === "3d") setDimension("3d");
    } catch {
      /* private mode: flat is a fine default, and never nag about it */
    }
  }, [setDimension]);

  if (phase !== "exploring" && phase !== "revealing") return null;

  const selected = spec?.nodes.find((node) => node.id === selectedId) ?? null;
  const role = explanation?.meta.role;
  // Recomputed every tick from the wavefront, so the caption always matches
  // the picture. A total printed while the wave is still moving would be a
  // line that disagrees with the thing it is describing.
  const impact = impactCounts(blast, rippleFront, rippleEndpoints);
  const repoName = repoUrl?.replace(/^https?:\/\/github\.com\//, "") ?? "";

  return (
    <>
      <header className="hud-top">
        <span className="brand">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/codelens-mark.svg" alt="" width={40} height={40} />
          CodeLens
        </span>
        <span className="repo">{repoName}</span>
        <SearchBar />
        {/* The one link out of the canvas. The graph answers "what is this
            shaped like"; it has no way to answer "what is this for", and
            that question is the first one a stranger has. */}
        {snapshotId !== null && (
          <Link className="overview-open" href={`/overview/${snapshotId}`} title="What is this project?">
            Overview
          </Link>
        )}
        {/* Analysing a second repository used to mean reloading the page:
            the only route to the input was losing the tab you were on. The
            graph is still one repository at a time — the canvas, the store
            and the WebGL context all assume that — but leaving one is now a
            button rather than a refresh. */}
        <button
          className="new-repo"
          onClick={reset}
          title="Analyse a different repository"
        >
          New repo
        </button>
        <button
          className="guide-open"
          onClick={() => setGuide(true)}
          title="What am I looking at?"
          aria-label="Graph guide"
        >
          ⓘ
        </button>
        <button className="palette-open" onClick={() => setPalette(true)}>
          <span className="kbd">⌘K</span>
        </button>
        {/* Depth of detail and dimensionality are both "how am I looking at
            this", so they sit together. */}
        <nav className="zoom dimension">
          {DIMENSIONS.map((option) => (
            <button
              key={option.id}
              className={option.id === dimension ? "active" : ""}
              onClick={() => setDimension(option.id)}
              title={option.hint}
            >
              {option.label}
            </button>
          ))}
        </nav>
        <nav className="zoom">
          {[1, 2, 3].map((level) => (
            <button
              key={level}
              className={level === zoom ? "active" : ""}
              onClick={() => setZoom(level)}
              title={LEVEL_NAMES[level - 1]}
            >
              L{level}
            </button>
          ))}
        </nav>
      </header>

      {/* A query's answer lives on the graph; this only names it. */}
      {overlay && (
        <div className="overlay-bar">
          <span className="overlay-label">
            {overlay.label} · {overlay.count}
          </span>
          {overlay.detail && <span className="overlay-detail">{overlay.detail}</span>}
          <button className="overlay-clear" onClick={clearOverlay} aria-label="Clear">
            ✕
          </button>
        </div>
      )}

      {/* When something the reader asked for did not happen. Above the
          readout rather than beside the overlay bar, because the two can be
          true at once and a notice must never sit on top of the answer it is
          apologising about. Yellow: a request did not complete, which is a
          warning, not a broken product. */}
      {notice && (
        <div className="notice-bar" role="status">
          <span className="notice-text">{notice}</span>
          <button className="overlay-clear" onClick={clearNotice} aria-label="Dismiss">
            ✕
          </button>
        </div>
      )}

      {/* A repository the parser could only partly read, said on the canvas
          rather than only on the overview page. Someone reading the graph
          has no other way to know that code they can see in their editor is
          missing from the picture in front of them — and they will take the
          picture for the whole repository, because that is what it looks
          like. Absent when everything was read, so it never becomes chrome. */}
      {gap && (
        <div className="coverage-bar" role="status">
          <span className="coverage-mark">partial</span>
          <span>
            Read {gap.read.toLocaleString()} of {gap.found.toLocaleString()} files.{" "}
            {gap.unread} not read — this graph is missing that code.
          </span>
        </div>
      )}

      {/* The one-line readout. Says where you are, or what you are focused on
          — never both, and never more than a line. */}
      <footer className="hud-bottom">
        {rippleFor && blast ? (
          <span>
            <span className="hud-impact">IMPACT</span> {impact.files} files ·{" "}
            {impact.modules} modules
            {impact.endpoints > 0 && <> · {impact.endpoints} endpoints</>} ·{" "}
            {impact.hops} of {impact.maxHops} hops
            <span className="hud-hint"> — {STAGE_COPY[impact.stage]}</span>
          </span>
        ) : selected ? (
          <span>
            <span className="hud-focus">FOCUS</span> {selected.label}
            {role && (
              <>
                {" · "}
                {role.direct_dependencies} dependencies · {role.direct_dependents} dependents
              </>
            )}
          </span>
        ) : (
          <span>
            <span className="hud-level">
              L{zoom} · {LEVEL_NAMES[zoom - 1].toUpperCase()}
            </span>
            {spec && (
              <>
                {" "}
                {spec.nodes.length} nodes · {spec.edges.length} relationships
              </>
            )}
            <span className="hud-hint"> · Click to inspect · Double-click to dive in</span>
          </span>
        )}
      </footer>
    </>
  );
}
