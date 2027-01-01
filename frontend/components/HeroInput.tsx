"use client";

import { useState } from "react";
import { useGraphStore } from "@/lib/store";

/** The landing screen is the trailer (EXPERIENCE.md): black, one line,
 *  one input. No feature grid, no paragraphs. */
/** "https://github.com/pallets/click" -> "pallets/click". Falls back to the
 *  whole string, which is still better than showing nothing. */
function shortName(repoUrl: string): string {
  return repoUrl.replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "");
}

export default function HeroInput() {
  const phase = useGraphStore((s) => s.phase);
  const error = useGraphStore((s) => s.error);
  const notice = useGraphStore((s) => s.notice);
  const analyze = useGraphStore((s) => s.analyze);
  const restoring = useGraphStore((s) => s.restoring);
  const resumable = useGraphStore((s) => s.resumable);
  const restore = useGraphStore((s) => s.restore);
  const [value, setValue] = useState("");

  if (phase !== "idle") return null;

  // Reopening is not analysing: no stages, no pipeline overlay, nothing to
  // narrate. It takes about 150ms, so this is usually a single frame — but
  // on a sleeping server it is the whole wait, and a frozen landing screen
  // with a live input the reader can type into would be worse than a line
  // that says what is happening.
  if (restoring) {
    return (
      <div className="overlay">
        <div className="hero">
          <p className="hero-restoring">Reopening the last repository…</p>
        </div>
      </div>
    );
  }

  const submit = (source: string) => {
    if (source.trim()) void analyze(source.trim());
  };

  return (
    <div className="overlay">
      <div className="hero">
        {/* The artwork is the product's name, so the headline below it no
            longer has to be. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          className="hero-logo"
          src="/codelens-logo.webp"
          alt="CodeLens"
          width={640}
          height={457}
        />
        <h1>Understand software, not files.</h1>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            submit(value);
          }}
        >
          <input
            autoFocus
            value={value}
            onChange={(event) => setValue(event.target.value)}
            placeholder="https://github.com/owner/repo"
            spellCheck={false}
          />
          <button type="submit">Understand</button>
        </form>
        <div className="try-row">
          <span>try</span>
          {["psf/requests", "pallets/flask", "pallets/click"].map((repo) => (
            <button key={repo} onClick={() => submit(`https://github.com/${repo}`)}>
              {repo}
            </button>
          ))}
        </div>
        {/* The graph the server already has. Offering it is the difference
            between 150ms and a full re-analysis, and it is the common case
            after a reload or a shared link. */}
        {resumable && (
          <p className="resume-row">
            <button className="resume" onClick={() => void restore(resumable.snapshot_id)}>
              Reopen {shortName(resumable.repo_url)}
            </button>
            <span>already analysed</span>
          </p>
        )}
        {error && <p className="error">{error}</p>}
        {notice && <p className="notice">{notice}</p>}
      </div>
    </div>
  );
}
