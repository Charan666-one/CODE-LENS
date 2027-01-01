"use client";

import { useEffect, useRef } from "react";
import dynamic from "next/dynamic";
import HeroInput from "@/components/HeroInput";
import { SNAPSHOT_PARAM, useGraphStore } from "@/lib/store";
import CommandPalette from "@/components/CommandPalette";
import GraphGuide from "@/components/GraphGuide";
import HUD from "@/components/HUD";
import NodeInspector from "@/components/NodeInspector";
import UnderstandingOverlay from "@/components/UnderstandingOverlay";

// Both renderers need the browser's WebGL context; never render either on
// the server. Splitting them also keeps three.js out of the bundle a reader
// who never opens the deep view has to download.
const GraphCanvas = dynamic(() => import("@/components/GraphCanvas"), { ssr: false });
const Graph3DCanvas = dynamic(() => import("@/components/Graph3DCanvas"), { ssr: false });

/** One canvas. The graph fills the stage; everything else floats over it and
 *  only when it has something to say. */
export default function Home() {
  // Only one canvas is ever mounted, so only one WebGL context is ever live.
  // Everything that survives the swap — phase, spec, selection, the ripple in
  // progress — lives in the store, which is why switching mid-wave continues
  // the wave instead of restarting it.
  const dimension = useGraphStore((s) => s.dimension);
  const restore = useGraphStore((s) => s.restore);
  const checkResumable = useGraphStore((s) => s.checkResumable);

  // What happens on arrival, which until now was: nothing.
  //
  // The store is memory, so a reload used to drop the open repository
  // entirely and ask for it to be analysed again — 40 seconds to get back
  // to a graph the server already had. The address bar now carries the
  // snapshot, so a refresh, a restored tab or a shared link reopens it in
  // about 150ms.
  //
  // With no snapshot in the URL this asks what the server is holding, which
  // does two useful things at once: it lets the landing screen offer that
  // graph instead of rebuilding it, and on a sleeping free instance it is
  // the request that starts the wake-up — so the server is coming back
  // while the reader is still typing rather than after they press Understand.
  const arrived = useRef(false);
  useEffect(() => {
    if (arrived.current) return; // StrictMode mounts twice in development
    arrived.current = true;
    const raw = new URLSearchParams(window.location.search).get(SNAPSHOT_PARAM);
    const snapshotId = raw === null ? Number.NaN : Number(raw);
    if (Number.isInteger(snapshotId) && snapshotId > 0) void restore(snapshotId);
    else void checkResumable();
  }, [restore, checkResumable]);

  return (
    <main className="stage">
      {dimension === "3d" ? <Graph3DCanvas /> : <GraphCanvas />}
      <HeroInput />
      <UnderstandingOverlay />
      <HUD />
      <NodeInspector />
      <CommandPalette />
      <GraphGuide />
    </main>
  );
}
