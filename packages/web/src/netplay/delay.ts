/**
 * Adaptive input delay (T29). The host measures the round-trip time to every
 * peer **in the lobby** (RTC `getStats`) and picks the lockstep delay once,
 * before the match starts, so every peer agrees on it via `game.start`
 * (docs/03-netplay-protocol.md, docs/contracts/input-packet.md).
 *
 * Pure and deterministic: no clock, no randomness. The result depends only on
 * the measured RTTs, so the chosen delay is reproducible for the same inputs.
 *
 * An input only travels **one way** before it is needed, so D covers half the
 * RTT plus a margin for jitter and for the wait until the next display refresh.
 * The loops keep the schedule lead at exactly D (T55), so D is what the player
 * feels: every extra frame here is 17 ms of button delay.
 */

export interface InputDelayOptions {
  /** Duration of one simulated frame in ms; defaults to 60 Hz. */
  frameMs?: number;
  /** Smallest delay in frames (docs/03: 2-3); default 2. */
  min?: number;
  /** Largest delay in frames; default 7. */
  max?: number;
}

const DEFAULT_FRAME_MS = 1000 / 60;
const DEFAULT_MIN_DELAY = 2;
/** The lead is D + 1 frames and must fit one 8-frame redundant packet (T53). */
const DEFAULT_MAX_DELAY = 7;
/** Jitter + refresh-quantisation margin, in frames. */
const MARGIN_FRAMES = 1.5;

/**
 * Pick the input delay D from the peers' measured RTTs (ms). D is the worst
 * one-way time (RTT / 2) plus the margin, rounded up to whole frames and clamped
 * to `[min, max]`. Non-finite/negative readings are ignored; with no usable
 * reading the delay floors at `min`.
 */
export function selectInputDelay(
  rttsMs: readonly number[],
  options: InputDelayOptions = {},
): number {
  const frameMs = options.frameMs ?? DEFAULT_FRAME_MS;
  const min = options.min ?? DEFAULT_MIN_DELAY;
  const max = options.max ?? DEFAULT_MAX_DELAY;

  let worst = 0;
  for (const rtt of rttsMs) {
    if (Number.isFinite(rtt) && rtt > worst) worst = rtt;
  }
  const frames = Math.ceil(worst / 2 / frameMs + MARGIN_FRAMES);
  return Math.min(max, Math.max(min, frames));
}

/**
 * Input delay for rollback: one frame less than lockstep, because prediction
 * hides the jitter margin. A fixed 2-frame delay made both peers rewind on every
 * button change at 100 ms RTT, which cost more time than it hid (T55).
 */
export function selectRollbackDelay(rttsMs: readonly number[]): number {
  const withMargin = selectInputDelay(rttsMs, { max: DEFAULT_MAX_DELAY + 1 });
  return Math.max(DEFAULT_MIN_DELAY, withMargin - 1);
}
