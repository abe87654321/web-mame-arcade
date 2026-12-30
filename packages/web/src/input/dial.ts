import { BUTTON_BITS } from "./buttons";

/**
 * Turns a rotary joystick to where a finger points (T88). The game has only two buttons
 * for it, which turn it slowly while they are held, and says which way the player aims.
 * What it cannot say is how far the dial is on its way to the next click, nor what the
 * buttons do that were sent and have not run yet. So this keeps count of both, and what
 * the game says corrects the count. Pure state: no DOM and no clock.
 *
 * Directions are eighths of a turn, clockwise from up.
 */

const AROUND = 8;
/** Clicks per frame that a button is held: MAME's `PORT_KEYDELTA(1)` at 15%. */
const PER_FRAME = 0.15;
/** Turn on for a frame or two after the click, so that a small error does not undo it. */
const INSIDE = 0.35;
/** More frames than a match ever goes back. */
const KEEP_SENT = 60;

const { b5: BACK, b6: ON } = BUTTON_BITS;

/** The short way round: from -4 up to 4. */
const short = (turn: number): number =>
  ((((turn + AROUND / 2) % AROUND) + AROUND) % AROUND) - AROUND / 2;

export interface Dial {
  /** The buttons the game was given, or will be. */
  sent(frame: number, mask: number): void;
  /**
   * The button to hold in `frame`. `aim` is what the game says before it runs `next`.
   * With `wanted` null it still ends the turn that it began.
   */
  turn(aim: number, wanted: number | null, next: number, frame: number): number;
  /** Nobody is there to aim. */
  forget(): void;
}

export function createDial(): Dial {
  const masks = new Map<number, number>();
  /** Where the dial is; a direction is as wide as 1, with its middle at the whole number. */
  let at: number | null = null;
  /** The frame that `at` is before. */
  let upTo = 0;
  let goal: number | null = null;

  const turned = (from: number, to: number): number => {
    let sum = 0;
    for (let frame = from; frame < to; frame += 1) {
      const mask = masks.get(frame) ?? 0;
      sum += (mask & ON ? PER_FRAME : 0) - (mask & BACK ? PER_FRAME : 0);
    }
    return sum;
  };

  return {
    sent: (frame, mask) => void masks.set(frame, mask),
    turn(aim, wanted, next, frame) {
      if (at !== null) at += turned(upTo, next);
      upTo = next;
      const off = at === null ? 0 : short(at - aim);
      at = aim + Math.min(0.5, Math.max(-0.5, off));
      for (const old of masks.keys()) {
        if (old < next - KEEP_SENT || old >= frame) masks.delete(old);
      }
      goal = wanted ?? goal;
      if (goal === null) return 0;
      const gap = short(goal - at - turned(next, frame));
      if (Math.abs(gap) > INSIDE) return gap > 0 ? ON : BACK;
      if (aim === goal) goal = null;
      return 0;
    },
    forget() {
      goal = null;
    },
  };
}
