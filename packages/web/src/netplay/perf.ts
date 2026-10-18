/**
 * Netplay performance meter (T54). Pure and clock-injected: it records how a
 * tick spends its budget so the T54 decision is made from measurements, not
 * from the feel of one bad match.
 *
 * Determinism: telemetry only. The injected clock is never passed to
 * `core.step`; timing reads cannot make two peers diverge.
 *
 * Every `measure("tick", ...)` is one animation tick. Nested `measure` calls
 * (a step, a save, a send) are accumulated and subtracted from the tick total
 * to expose the residual JS/browser time.
 */

export type PerfPart = "step" | "save" | "hash" | "send" | "load" | "render";

/** Mean seconds per tick for each named part; 0 until sampled. */
export type PerfParts = Record<PerfPart, number>;

export interface PerfSnapshot {
  /** Animation ticks measured. */
  samples: number;
  raf: {
    /** rAF arrivals inside the rolling window. */
    arrivals: number;
    /** Frames per second over the rolling window, 0 with < 2 arrivals. */
    fps: number;
    /** Longest gap between rAF arrivals since reset, ms. */
    longestGapMs: number;
    /** Gaps over 50 ms since reset (a visibly missed frame). */
    gapsOver50: number;
  };
  tick: {
    meanMs: number;
    p95Ms: number;
    maxMs: number;
  };
  /** Ticks that stepped at least one frame (waiting ticks excluded). */
  activeSamples: number;
  /** Tick duration over active ticks only; a waiting tick is not a budget. */
  activeTick: {
    meanMs: number;
    p95Ms: number;
    maxMs: number;
  };
  /** Mean ms per active tick spent in each named part. */
  activeParts: PerfParts;
  /** Mean ms per active tick outside `core.step`. */
  activeOutsideCoreMs: number | null;
  /** `activeOutsideCoreMs` as a percentage of the active tick. */
  activeOutsideCorePct: number | null;
  /** Mean ms per tick spent in each named part. */
  parts: PerfParts;
  /** Mean ms per tick not attributed to a named part (JS/GC/scheduling). */
  residualMs: number | null;
  /** Mean ms per tick outside `core.step` (step includes OSD presentation). */
  outsideCoreMs: number | null;
  /** `outsideCoreMs` as a percentage of the mean tick. */
  outsideCorePct: number | null;
}

/** A named part, or `"tick"` for the whole animation tick. */
export type PerfMeasurePart = PerfPart | "tick";

export interface PerfMeter {
  /** Record one animation-frame arrival (defaults to the injected clock). */
  noteRaf(at?: number): void;
  /** Time `fn` and attribute it to `part`; returns `fn`'s value unchanged. */
  measure<T>(part: PerfMeasurePart, fn: () => T): T;
  snapshot(): PerfSnapshot;
  reset(): void;
}

export interface PerfDeps {
  /** Milliseconds clock. Only telemetry reads it. */
  now: () => number;
  /** Rolling window for the FPS estimate; default 1000 ms. */
  windowMs?: number;
}

const DEFAULT_WINDOW_MS = 1000;
const MS_PER_SECOND = 1000;
const LONG_GAP_MS = 50;

const PARTS: readonly PerfPart[] = [
  "step",
  "save",
  "hash",
  "send",
  "load",
  "render",
];

function emptyParts(): PerfParts {
  return { step: 0, save: 0, hash: 0, send: 0, load: 0, render: 0 };
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.max(
    0,
    Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1),
  );
  return sorted[index] ?? 0;
}

export function createPerfMeter(deps: PerfDeps): PerfMeter {
  const windowMs = deps.windowMs ?? DEFAULT_WINDOW_MS;
  const arrivals: number[] = [];
  const tickSamples: number[] = [];
  const activeTickSamples: number[] = [];
  const partTotals = emptyParts();
  let tickTotal = 0;
  let activeTickTotal = 0;
  let longestGapMs = 0;
  let gapsOver50 = 0;
  let lastRafAt: number | null = null;

  return {
    noteRaf(at?: number): void {
      const nowAt = at ?? deps.now();
      if (lastRafAt !== null) {
        const gap = Math.max(0, nowAt - lastRafAt);
        if (gap > longestGapMs) longestGapMs = gap;
        if (gap > LONG_GAP_MS) gapsOver50 += 1;
      }
      lastRafAt = nowAt;
      arrivals.push(nowAt);
      const floor = nowAt - windowMs;
      while (arrivals.length > 0 && arrivals[0]! < floor) arrivals.shift();
    },

    measure<T>(part: PerfMeasurePart, fn: () => T): T {
      const startedAt = deps.now();
      const stepBefore = partTotals.step;
      try {
        return fn();
      } finally {
        const elapsed = Math.max(0, deps.now() - startedAt);
        if (part === "tick") {
          tickTotal += elapsed;
          tickSamples.push(elapsed);
          // A tick that stepped at least one frame is the only one whose
          // duration is a frame budget; waiting ticks are mostly idle.
          if (partTotals.step > stepBefore) {
            activeTickTotal += elapsed;
            activeTickSamples.push(elapsed);
          }
        } else {
          partTotals[part] += elapsed;
        }
      }
    },

    snapshot(): PerfSnapshot {
      const samples = tickSamples.length;
      const activeSamples = activeTickSamples.length;
      const meanTick = samples > 0 ? tickTotal / samples : 0;
      const meanActiveTick =
        activeSamples > 0 ? activeTickTotal / activeSamples : 0;
      const parts = emptyParts();
      const activeParts = emptyParts();
      let partSum = 0;
      for (const part of PARTS) {
        parts[part] = samples > 0 ? partTotals[part] / samples : 0;
        activeParts[part] =
          activeSamples > 0 ? partTotals[part] / activeSamples : 0;
        partSum += partTotals[part];
      }
      const sorted = [...tickSamples].sort((a, b) => a - b);
      const sortedActive = [...activeTickSamples].sort((a, b) => a - b);
      const outsideCore =
        samples > 0 ? Math.max(0, (tickTotal - partTotals.step) / samples) : null;
      const activeOutsideCore =
        activeSamples > 0
          ? Math.max(0, (activeTickTotal - partTotals.step) / activeSamples)
          : null;
      const span =
        arrivals.length > 1
          ? (arrivals[arrivals.length - 1] ?? 0) - (arrivals[0] ?? 0)
          : 0;
      return {
        samples,
        raf: {
          arrivals: arrivals.length,
          fps:
            arrivals.length > 1 && span > 0
              ? ((arrivals.length - 1) * MS_PER_SECOND) / span
              : 0,
          longestGapMs,
          gapsOver50,
        },
        tick: {
          meanMs: meanTick,
          p95Ms: percentile(sorted, 0.95),
          maxMs: sorted[sorted.length - 1] ?? 0,
        },
        activeSamples,
        activeTick: {
          meanMs: meanActiveTick,
          p95Ms: percentile(sortedActive, 0.95),
          maxMs: sortedActive[sortedActive.length - 1] ?? 0,
        },
        activeParts,
        activeOutsideCoreMs: activeOutsideCore,
        activeOutsideCorePct:
          activeOutsideCore !== null && meanActiveTick > 0
            ? (activeOutsideCore / meanActiveTick) * 100
            : null,
        parts,
        residualMs:
          samples > 0 ? Math.max(0, (tickTotal - partSum) / samples) : null,
        outsideCoreMs: outsideCore,
        outsideCorePct:
          outsideCore !== null && meanTick > 0
            ? (outsideCore / meanTick) * 100
            : null,
      };
    },

    reset(): void {
      arrivals.length = 0;
      tickSamples.length = 0;
      activeTickSamples.length = 0;
      for (const part of PARTS) partTotals[part] = 0;
      tickTotal = 0;
      activeTickTotal = 0;
      longestGapMs = 0;
      gapsOver50 = 0;
      lastRafAt = null;
    },
  };
}
