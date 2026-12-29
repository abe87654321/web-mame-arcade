import { BUTTON_BITS } from "./buttons";
import {
  createStick,
  pullTo,
  SLOP,
  TAP_MAX_MS,
  TAP_MIN_MS,
  type Bounds,
  type Point,
  type Pull,
  type TouchControls,
  type TouchSettings,
} from "./touch";

/**
 * Touch controls that keep both hands busy (T84): one finger drags the ship, a
 * second one uses the second button without stopping it, and a double tap turns
 * automatic fire off and on. A tap does not move the ship, so none of these wait
 * to see whether another tap follows. Like `touch.ts`: no DOM and no clock.
 *
 * In a game that is driven, not flown (T85), the first finger is a stick instead: it
 * holds the direction from where it landed, so nobody has to know where the tank is.
 */

/** The second tap of a double tap comes this soon after the first one. */
export const DOUBLE_TAP_MS = 300;

/** The stick's middle follows a finger that is further away, so turning takes little travel. */
export const STICK_REACH = 12;
/** A finger must be this much further along the other axis to turn: about 5 degrees. */
const TURN = 1.2;

/** A stick with four directions under a finger, which `at` moves. */
function createFourWay(sensitivity: () => number) {
  let middle: Point | null = null;
  let held = 0;
  const sideways = BUTTON_BITS.left | BUTTON_BITS.right;
  return {
    down(at: Point | null): void {
      middle = at && { ...at };
      held = 0;
    },
    held: () => held,
    at(at: Point): void {
      if (!middle) return;
      const dx = (at.x - middle.x) * sensitivity();
      const dy = (at.y - middle.y) * sensitivity();
      const far = Math.hypot(dx, dy);
      // It lets go closer to the middle than it takes hold, or it would flutter there.
      if (far <= (held ? SLOP / 2 : SLOP)) {
        held = 0;
        return;
      }
      const favor = held === 0 ? 1 : held & sideways ? TURN : 1 / TURN;
      held =
        Math.abs(dx) * favor >= Math.abs(dy)
          ? dx < 0 ? BUTTON_BITS.left : BUTTON_BITS.right
          : dy < 0 ? BUTTON_BITS.up : BUTTON_BITS.down;
      if (far <= STICK_REACH) return;
      const over = (far - STICK_REACH) / far;
      middle = { x: middle.x + (at.x - middle.x) * over, y: middle.y + (at.y - middle.y) * over };
    },
  };
}

interface First {
  id: number;
  at: Point;
  since: number;
  pull: Pull;
  /** Neither dragged nor joined by a second finger yet. */
  canTap: boolean;
  /** A tap now would be the second one. */
  again: boolean;
  /** Not when the ship came back under a finger that was already there. */
  lift: boolean;
}

export function createActionControls(options: {
  /** Where the ship can go. */
  reach: Bounds;
  settings: () => TouchSettings;
  near?: number;
  slowStick?: boolean;
  /** The first finger is a stick with four directions. */
  fourWay?: boolean;
}): TouchControls & { firing(): boolean } {
  const { reach, settings } = options;
  const stick = createStick(options);
  const fourWay = options.fourWay ? createFourWay(() => settings().sensitivity) : null;
  /** The finger that steers. When it lifts, the second one does not take over. */
  let first: First | null = null;
  let second: number | null = null;
  let target: Point | null = null;
  let lastShip: Point | null = null;
  /** When a tap ended that may be the first of two. */
  let tapped: number | null = null;
  let press = false;
  let fire = true;

  const follow = (ship: Point): void => {
    if (!first) return;
    const { sensitivity } = settings();
    const { pull, at, lift } = first;
    target = pullTo(pull, at, ship, { reach, sensitivity, lift }) ?? target;
  };

  return {
    down(id, at, time) {
      if (first?.id === id || second === id) return;
      if (!first) {
        const again = tapped !== null && time - tapped <= DOUBLE_TAP_MS;
        const pull = { from: at, ship: null, slop: SLOP };
        first = { id, at, since: time, pull, canTap: true, again, lift: true };
        tapped = null;
        fourWay?.down(at);
      } else if (second === null) {
        second = id;
        first.canTap = false;
        press = true;
      }
    },
    move(id, at) {
      if (first?.id !== id) return;
      first.at = at;
      fourWay?.at(at);
      const { from } = first.pull;
      if (Math.hypot(at.x - from.x, at.y - from.y) > SLOP) first.canTap = false;
    },
    up(id, time, cancelled = false) {
      if (second === id) second = null;
      if (first?.id !== id) return;
      const held = time - first.since;
      if (first.canTap && !cancelled && held >= TAP_MIN_MS && held <= TAP_MAX_MS) {
        if (first.again) fire = !fire;
        else tapped = time;
      }
      // A flick can be over before a frame has seen it.
      if (!cancelled && lastShip) follow(lastShip);
      first = null;
      fourWay?.down(null);
    },
    steer(ship, _time, _ground, step) {
      if (fourWay) return fourWay.held();
      lastShip = ship;
      if (!ship) {
        target = null;
        if (first) {
          first.pull = { from: first.at, ship: null, slop: SLOP };
          first.lift = false;
        }
        return 0;
      }
      follow(ship);
      if (!target) return 0;
      const held = stick(ship, target, step);
      if (held === null) target = null;
      return held ?? 0;
    },
    takeBomb() {
      const wanted = press;
      press = false;
      return wanted;
    },
    firing: () => fire,
  };
}
