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
 */

/** The second tap of a double tap comes this soon after the first one. */
export const DOUBLE_TAP_MS = 300;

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
}): TouchControls & { firing(): boolean } {
  const { reach, settings } = options;
  const stick = createStick(options);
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
      } else if (second === null) {
        second = id;
        first.canTap = false;
        press = true;
      }
    },
    move(id, at) {
      if (first?.id !== id) return;
      first.at = at;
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
    },
    steer(ship, _time, _ground, step) {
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
