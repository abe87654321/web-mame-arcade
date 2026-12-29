/**
 * What a viewer reports for the match's input log (T80), so that a watcher who
 * looks late can be looked into afterwards. It only observes the playback.
 */
import type { ViewerStats } from "@wma/protocol";

const REPORT_MS = 2000;

export interface ViewerTick {
  /** Frames stepped by this refresh, and how long that took, ms. */
  steps: number;
  busy: number;
  /** Frame on the screen, and the newest frame it has the inputs for. */
  frame: number;
  newest: number;
  /** Times it ran out of inputs so far. */
  stops: number;
}

export function createViewerReport(deps: {
  version: string;
  send: (stats: ViewerStats) => void;
}): { tick(now: number, tick: ViewerTick): void } {
  let since: number | null = null;
  let lastStep = 0;
  let steps = 0;
  let refreshes = 0;
  let longest = 0;
  let busy = 0;
  let stopsBefore = 0;

  return {
    tick(now, tick) {
      if (since === null) {
        since = now;
        lastStep = now;
        stopsBefore = tick.stops;
        return;
      }
      refreshes += 1;
      steps += tick.steps;
      busy += tick.busy;
      longest = Math.max(longest, now - lastStep);
      if (tick.steps > 0) lastStep = now;
      if (now - since < REPORT_MS) return;
      deps.send({
        t: "viewer.stats",
        version: deps.version,
        frame: tick.frame,
        newest: tick.newest,
        steps,
        refreshes,
        stops: tick.stops - stopsBefore,
        longest: Math.max(0, Math.round(longest)),
        busy: steps > 0 ? Math.max(0, Math.round((busy / steps) * 10) / 10) : 0,
      });
      since = now;
      stopsBefore = tick.stops;
      steps = refreshes = longest = busy = 0;
    },
  };
}
