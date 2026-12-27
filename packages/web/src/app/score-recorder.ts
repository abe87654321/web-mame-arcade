import { BUTTON_BITS } from "../input/buttons";

/**
 * Keeps one play session's best score for the lobby's scoreboards (T59). It only
 * reads the score, so it never affects the emulation.
 *
 * Nothing is recorded until the player presses Start: before that the score cell
 * holds the demo's score, or whatever the memory test left there. A value counts
 * once two samples in a row are at least that high, which drops one-off garbage.
 */

export interface ScoreRecorderDeps {
  /** The player's current score; throws when this game's score is unknown. */
  readScore: () => number;
  /** Whether buttons reach the game now (an online match is running). */
  active: () => boolean;
  save: (score: number | null) => void;
  /** Samples between two reports while the score is rising. */
  saveEvery?: number;
}

export interface ScoreRecorder {
  /** Tell the recorder which buttons are held, every frame. */
  buttons(mask: number): void;
  /** Read the score; call about once per second. */
  sample(): void;
  /** Report the final score; call before the game is torn down. */
  finish(): void;
}

export function createScoreRecorder(deps: ScoreRecorderDeps): ScoreRecorder {
  const saveEvery = deps.saveEvery ?? 10;
  let started = false;
  let previous: number | null = null;
  let best: number | null = null;
  let saved: number | null = null;
  let sinceSave = 0;

  const read = (): number | null => {
    try {
      const score = deps.readScore();
      return Number.isSafeInteger(score) && score >= 0 ? score : null;
    } catch {
      return null;
    }
  };
  const save = (): void => {
    saved = best;
    sinceSave = 0;
    deps.save(best);
  };
  const sample = (): void => {
    if (!started) return;
    const score = read();
    if (score !== null && previous !== null) {
      best = Math.max(best ?? 0, Math.min(previous, score));
    }
    previous = score;
    sinceSave += 1;
    if (best !== saved && sinceSave >= saveEvery) save();
  };

  return {
    buttons(mask) {
      if (started || !(mask & BUTTON_BITS.start) || !deps.active()) return;
      started = true;
      save();
    },
    sample,
    finish() {
      sample();
      sample();
      if (started && best !== saved) save();
      started = false;
    },
  };
}
