"use client";

import Link from "next/link";
import { use, useEffect, useState } from "react";
import { ApiError, fetchLearningPath, fetchOverview, fetchRepoFacts } from "@/lib/api";
import { startingFiles } from "@/lib/overview";
import type { NarratedAnswer, RepoFacts } from "@/lib/types";

/** The project, explained — the one page in this product that is prose.
 *
 *  Everything else here refuses to open a page: a query draws its answer on
 *  the graph, and that rule is what keeps the canvas the interface. This is
 *  the deliberate exception, for the one question the canvas cannot answer.
 *  A graph shows what a codebase *is shaped like*; it has no way to say what
 *  it is *for*. That lives in the README, in prose the parser skips, and a
 *  reader who has never seen the repository needs it before any of the
 *  shapes mean anything.
 *
 *  The snapshot id is in the URL rather than read from the store, so the
 *  page survives a reload and can be sent to someone else — which is most of
 *  the point of having a page at all.
 */
/** CodeLens stores one repository at a time, so a link to a repository
 *  that has since been replaced is an ordinary thing to arrive at — not a
 *  malformed id and not a server fault. The server says "no snapshot 7",
 *  which is true and tells the reader nothing about why or what to do. */
const _REPLACED =
  "This repository is no longer loaded — CodeLens keeps one at a time, " +
  "and analysing another replaced it. Analyse it again to see this page.";

function _explain(failure: Error): string {
  if (failure instanceof ApiError && failure.status === 404) return _REPLACED;
  return failure.message;
}

export default function OverviewPage({
  params,
}: {
  params: Promise<{ snapshot: string }>;
}) {
  const { snapshot } = use(params);
  const snapshotId = Number(snapshot);

  const [facts, setFacts] = useState<RepoFacts | null>(null);
  const [answer, setAnswer] = useState<NarratedAnswer | null>(null);
  const [startWith, setStartWith] = useState<string[]>([]);
  const [factsError, setFactsError] = useState<string | null>(null);
  const [narrationFailed, setNarrationFailed] = useState(false);

  // The measurements and the reading order need no model and must appear even
  // when narration is unavailable; showing an apology with nothing behind it
  // would waste the reader's trip.
  useEffect(() => {
    if (!Number.isFinite(snapshotId)) {
      setFactsError("That is not a snapshot id.");
      return;
    }
    let cancelled = false;
    void fetchRepoFacts(snapshotId)
      .then((result) => {
        if (cancelled) return;
        setFacts(result);
        // The server has just answered, so a refusal now is about the model.
        return fetchOverview(snapshotId)
          .then((narrated) => !cancelled && setAnswer(narrated))
          .catch(() => !cancelled && setNarrationFailed(true));
      })
      .catch((failure: Error) => {
        if (cancelled) return;
        setFactsError(_explain(failure));
        setNarrationFailed(true);
      });
    // A reading order is a bonus: without it the page is shorter, not broken.
    void fetchLearningPath(snapshotId)
      .then((result) => !cancelled && setStartWith(startingFiles(result.evidence_ids)))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [snapshotId]);

  const repoName = facts?.repo_url.replace(/^https?:\/\/github\.com\//, "") ?? "";
  const gone = factsError === _REPLACED;
  const intro = facts?.readme_intro ?? [];
  const unread = Object.entries(facts?.unsupported_languages ?? {});

  return (
    <main className="overview-page">
      <header className="overview-top">
        <Link href="/" className="overview-back">
          ← the graph
        </Link>
        <span className="overview-repo">{repoName}</span>
        {/* A reader can land here straight from a link, with no canvas
            behind them to say what they are looking at. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          className="overview-mark"
          src="/codelens-mark.svg"
          alt="CodeLens"
          width={40}
          height={40}
        />
      </header>

      <article className="overview-sheet">
        <h1 className="overview-title">{repoName || "This project"}</h1>

        {facts && (
          <>
            <p className="overview-lede">
              {facts.primary_language} · {facts.nodes.toLocaleString()} nodes ·{" "}
              {facts.edges.toLocaleString()} relationships
            </p>

            {/* Coverage, stated before the prose rather than after it. An
                explanation of a system half of which was never read is a
                different document, and the reader has to know which one
                they are holding. */}
            <p className="overview-coverage">
              Read <strong>{facts.parsed_file_count.toLocaleString()}</strong> of{" "}
              {facts.file_count.toLocaleString()} files.
              {unread.length > 0 && (
                <span className="overview-gap">
                  {" "}
                  Not read:{" "}
                  {unread.map(([language, count]) => `${language} (${count})`).join(", ")}{" "}
                  — CodeLens reads Python, JavaScript and TypeScript, so that part of
                  this repository is missing from everything below.
                </span>
              )}
              {!facts.has_readme && (
                <span className="overview-gap">
                  {" "}
                  No README was found, so the explanation below is built from the code
                  alone and cannot say what the project is <em>for</em>.
                </span>
              )}
            </p>
          </>
        )}

        {factsError && <p className="overview-error">{factsError}</p>}

        {/* Everything below needs the snapshot this page could not find. */}
        {gone ? (
          <p className="overview-error">
            <Link href="/">Analyse a repository</Link>
          </p>
        ) : (
          <>
        <hr className="overview-rule" />

        {answer ? (
          <>
            <div className="overview-prose">{renderMarkdown(answer.text)}</div>
            <p className="overview-model">
              Written by {answer.model ?? "a model"} from this repository&rsquo;s README
              and {answer.evidence_ids.length} measured facts about its graph.
            </p>
          </>
        ) : narrationFailed ? (
          // No model wrote anything, which is the default and not a fault, so
          // it is not presented as one. Turning narration on is the operator's
          // business and lives in DEPLOYING.md, not on a reader's page.
          <>
          <div className="overview-prose">
            {intro.length > 0 && (
              <>
                <h2>What it is for</h2>
                {intro.map((paragraph) => (
                  <p key={paragraph}>{paragraph}</p>
                ))}
              </>
            )}
            {startWith.length > 0 && (
              <>
                <h2>Where to start reading</h2>
                <p>The files the rest of the project depends on most:</p>
                <ol className="overview-files">
                  {startWith.map((path) => (
                    <li key={path}>{path}</li>
                  ))}
                </ol>
              </>
            )}
          </div>
          {facts && (
            <p className="overview-model">
              {intro.length > 0
                ? "The description is taken from the README. The reading order comes from the graph."
                : "The reading order comes from the graph."}{" "}
              No AI wrote this page.
            </p>
          )}
          </>
        ) : (
          <p className="overview-loading">Reading the repository…</p>
        )}
          </>
        )}
      </article>
    </main>
  );
}

/** The narrowest markdown renderer that serves this page: `## headings`,
 *  blank-line-separated paragraphs, nothing else.
 *
 *  A library would be the reflex, but the model is asked for exactly four
 *  headings and prose beneath them, so everything a full parser adds here is
 *  surface for a prompt to inject HTML through. The output is plain text in
 *  React elements, which cannot execute.
 *
 *  **A heading is found per line, not per block.** Splitting on blank lines
 *  alone assumed the model puts one between a heading and the prose under
 *  it, and it does not: it writes `## Heading\nBody`, which arrives as a
 *  single block whose `^#{1,3}` match then fails — `$` and `.*` cannot cross
 *  the newline. Every overview rendered all four of its headings as literal
 *  `##` inside a paragraph. The page had no `<h2>` in it at all.
 */
function renderMarkdown(text: string) {
  const rendered: React.ReactNode[] = [];
  for (const block of text.split(/\n{2,}/)) {
    let prose: string[] = [];
    // Paragraph lines are rejoined with their newlines so the bullet rule
    // below still sees line starts, and so a wrapped list stays a list.
    const flushProse = () => {
      const body = prose.join("\n").trim();
      prose = [];
      if (body) {
        rendered.push(
          <p key={rendered.length}>{body.replace(/^[-*]\s+/gm, "• ")}</p>,
        );
      }
    };
    for (const line of block.split("\n")) {
      const heading = line.match(/^\s*#{1,3}\s+(.*?)\s*$/);
      if (heading) {
        flushProse();
        rendered.push(<h2 key={rendered.length}>{heading[1]}</h2>);
      } else {
        prose.push(line);
      }
    }
    flushProse();
  }
  return rendered;
}
