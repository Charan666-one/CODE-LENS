"use client";

import { useEffect } from "react";
import { useGraphStore } from "@/lib/store";

/** The pipeline copy, in understanding-language (EXPERIENCE.md).
 *
 *  Honest theater: the lines below are the backend's REAL stages, with their
 *  REAL measured durations. Nothing here invents progress — if the pipeline
 *  had three stages, three lines appear.
 *
 *  They now arrive as they happen rather than all at the end. The server
 *  always reported each finished stage on every poll; the client used to
 *  read only the last reply, so a 41-second analysis showed "Contacting the
 *  pipeline…" for 40 of them and then replayed the past at speed.
 */
const STAGE_COPY: Record<string, string> = {
  cloned: "Reading repository…",
  parsed: "Parsing structure…",
  metrics: "Learning its history…",
  graph_built: "Building Repository Brain…",
};

/** The order the pipeline runs in, used only to name the work currently in
 *  flight. The server reports a stage when it *finishes*, so the running one
 *  is never in the list — but the pipeline is strictly sequential, so the
 *  first stage that has not reported yet is the one happening now. If that
 *  inference ever stops holding (a stage added, reordered, or skipped out of
 *  sequence) the fallback copy below says only that work is happening, which
 *  is the one thing that is certainly true. */
const PIPELINE_ORDER = ["cloned", "parsed", "metrics", "graph_built"];
const WORKING = "Working…";

export default function UnderstandingOverlay() {
  const phase = useGraphStore((s) => s.phase);
  const stages = useGraphStore((s) => s.stages);
  const stagesShown = useGraphStore((s) => s.stagesShown);
  const jobRunning = useGraphStore((s) => s.jobRunning);

  // A deployed instance that has been idle sleeps, and waking it can take a
  // minute during which the server accepts nothing — no job id, no stages,
  // nothing to report. The overlay used to sit on one unchanging line for
  // the whole of it, which reads as a hung page and is the reason to
  // reload; reloading then starts the wait again from zero. Naming the wait
  // does not shorten it, but it does tell the reader that waiting is the
  // right thing to do.
  //
  // This was a six-second stopwatch, which guessed: it accused a healthy
  // server of sleeping whenever a large repository simply took a while to
  // clone. The client now reports it the moment a health knock goes
  // unanswered, so the line is shown only when it is true.
  const waking = useGraphStore((s) => s.waking);
  const advanceStage = useGraphStore((s) => s.advanceStage);
  const beginReveal = useGraphStore((s) => s.beginReveal);

  useEffect(() => {
    if (phase !== "understanding" || stages.length === 0) return;
    // Never reveal a graph the server is still building. While the job runs,
    // "every known stage is shown" means "caught up", not "finished".
    if (jobRunning) return;
    if (stagesShown >= stages.length) {
      const done = window.setTimeout(beginReveal, 500); // beat of stillness
      return () => window.clearTimeout(done);
    }
    // Replay each real stage; compress its real duration into 250–900ms.
    const real = stages[stagesShown]?.seconds ?? 0.3;
    const delay = Math.min(900, Math.max(250, real * 400));
    const timer = window.setTimeout(advanceStage, delay);
    return () => window.clearTimeout(timer);
  }, [phase, stages, stagesShown, jobRunning, advanceStage, beginReveal]);

  if (phase !== "understanding") return null;

  // The percentage is of *measured work*, not of a timer.
  //
  // A progress bar that animates 0 → 100 on a guess is the standard way to
  // do this and it is a lie: it says "72% done" while knowing nothing about
  // what remains. These stages have already run, and each one reported the
  // seconds it actually cost, so the share of total time that the replay has
  // reached is a real fraction of real work. When every stage was a cache hit
  // the total is zero, there is no work to be a fraction of, and the readout
  // says so instead of dividing by nothing.
  const total = stages.reduce((sum, stage) => sum + stage.seconds, 0);
  const elapsed = stages
    .slice(0, stagesShown)
    .reduce((sum, stage) => sum + stage.seconds, 0);
  // Rounding is not allowed to reach 100 while a stage is still running. On
  // itsdangerous the git pass is 8.4s of 10.4s, so the last stage begins at
  // 99.6% and `Math.round` turned that into a readout claiming the work was
  // finished under a line that said it was not. 99 is the honest ceiling
  // until the last stage has actually landed.
  //
  // While the job is still running there is no honest percentage to show at
  // all: `total` is the sum of the stages that have *finished*, so the share
  // of it already shown is 100% at every moment, and the work still to come
  // has no measured size. The stage lines carry the progress instead.
  const finished = !jobRunning && stagesShown >= stages.length;
  const raw = total > 0 ? (elapsed / total) * 100 : null;
  const percent = jobRunning
    ? null
    : raw === null
      ? null
      : finished
        ? 100
        : Math.min(99, Math.round(raw));

  return (
    <div className="overlay">
      <div className="understanding">
        <p className="understanding-title">Understanding repository…</p>
        {stages.length === 0 && (
          // Same three-part shape as a real stage line. A bare text node in
          // this grid becomes an anonymous item in the 1rem marker column and
          // wraps one word per line.
          <p className="stage-line pending">
            <span className="stage-mark">●</span>
            <span className="stage-name">
              {waking
                ? "Waking the server — idle instances sleep, and starting one can take a minute."
                : "Contacting the pipeline…"}
            </span>
          </p>
        )}
        {stages.slice(0, stagesShown + 1).map((stage, index) => {
          const done = index < stagesShown;
          return (
            <p key={stage.stage} className={`stage-line ${done ? "done" : "pending"}`}>
              <span className="stage-mark">{done ? "✓" : "●"}</span>
              <span className="stage-name">{STAGE_COPY[stage.stage] ?? stage.stage}</span>
              {done && (
                <span className="stage-detail">
                  {stage.detail}
                  <span className="ms">
                    {/* A cache hit took no time, and "0ms" reads as a
                        measurement failure rather than as work not redone. */}
                    {stage.skipped ? "cached" : `${(stage.seconds * 1000).toFixed(0)}ms`}
                  </span>
                </span>
              )}
            </p>
          );
        })}
        {/* The work happening right now. The server names a stage only once
            it is over, so without this line the overlay goes quiet for the
            whole of the longest stage — on pallets/click that is the 30
            seconds of git history, with two ticks sitting above it and
            nothing to say the machine is still thinking. */}
        {jobRunning && stagesShown >= stages.length && (
          <p className="stage-line pending">
            <span className="stage-mark">●</span>
            <span className="stage-name">
              {STAGE_COPY[
                PIPELINE_ORDER.find(
                  (stage) => !stages.some((seen) => seen.stage === stage),
                ) ?? ""
              ] ?? WORKING}
            </span>
          </p>
        )}
        {/* No percentage while the job runs — see above. "already
            understood" is for a cached analysis, where the total really is
            zero, and must not stand in for "not measurable yet". */}
        {!jobRunning && stages.length > 0 && (
          <p className="stage-percent">
            {percent === null ? "already understood" : `${percent}%`}
          </p>
        )}
      </div>
    </div>
  );
}
