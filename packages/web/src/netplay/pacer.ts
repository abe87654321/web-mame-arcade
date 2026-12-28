/**
 * Wall-clock frame pacer (T55). `requestAnimationFrame` fires at the display's
 * refresh rate, not the game's, so the loops ask the pacer how many frames are
 * owed instead of advancing once per callback.
 *
 * Determinism: the clock only decides *when* a frame runs. It never reaches
 * `core.step`, so two peers with different clocks still step identical frames.
 */

/** The game clock every peer paces to, ms per frame. */
export const GAME_FRAME_MS = 1000 / 60;

/**
 * Accept a frame slightly early, so a 60 Hz display whose callbacks wobble
 * around 16.67 ms gets one frame per callback instead of a 0/2 judder.
 */
const EARLY_FRAMES = 0.25;

export interface Pacer {
  /** Whole frames owed right now (0 when the display is ahead of the game). */
  due(): number;
  /** Frames still owed after the last tick, e.g. while a replay is running. */
  backlog(): number;
  /** Record `frames` newly simulated frames. */
  consume(frames: number): void;
  /**
   * The loop could not advance: forgive the backlog but stay due, so the next
   * tick runs as soon as the input lands without a fast-forward burst.
   */
  stall(): void;
  /** Forget the elapsed time (pause/resume, resync). */
  reset(): void;
}

export function createPacer(options: {
  /** A function when the speed can change during a game. */
  frameMs: number | (() => number);
  now: () => number;
  /** Most frames of backlog to keep after a hitch. */
  maxDebt: number;
}): Pacer {
  const { frameMs, now, maxDebt } = options;
  const length = typeof frameMs === "function" ? frameMs : () => frameMs;
  let last: number | null = null;
  let debt = 1;

  return {
    due(): number {
      const at = now();
      if (last !== null) {
        debt = Math.min(maxDebt, debt + Math.max(0, at - last) / length());
      }
      last = at;
      return Math.max(0, Math.floor(debt + EARLY_FRAMES));
    },
    backlog: () => Math.max(0, debt),
    consume(frames: number): void {
      debt -= frames;
    },
    stall(): void {
      debt = Math.min(debt, 1);
    },
    reset(): void {
      last = null;
      debt = 1;
    },
  };
}
