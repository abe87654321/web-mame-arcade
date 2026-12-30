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
 * In a game where a tank drives (T85) or a soldier runs (T86), the first finger is a stick
 * instead: it holds the direction from where it landed, so nobody has to know where they are.
 * In Rygar (T87) a tap attacks once while the automatic attacks are off. In Guerrilla War (T88)
 * the second finger is a stick too, which aims the gun; without it the gun follows the first one.
 */

/** The second tap of a double tap comes this soon after the first one. */
export const DOUBLE_TAP_MS = 300;

/** How many directions a stick has. */
export type StickWays = 4 | 8;

/**
 * The stick's middle follows a finger that is further away than this, in game pixels, so
 * turning takes little travel. Eight directions need more room to tell them apart.
 */
export const STICK_REACH: Readonly<Record<StickWays, number>> = { 4: 12, 8: 16 };
/** A finger must be this many degrees past the border between two directions to turn. */
const TURN = 5;

const { up: UP, down: DOWN, left: LEFT, right: RIGHT } = BUTTON_BITS;
/** Clockwise from the right, as angles on a screen go. */
const ROUND = [RIGHT, RIGHT | DOWN, DOWN, DOWN | LEFT, LEFT, LEFT | UP, UP, UP | RIGHT];

/** A stick under a finger, which `at` moves. */
function createFingerStick(ways: StickWays, sensitivity: () => number) {
  const reach = STICK_REACH[ways];
  /** Degrees from one direction to the next. */
  const apart = 360 / ways;
  let middle: Point | null = null;
  /** The direction it holds, counted clockwise from the right. */
  let held: number | null = null;
  return {
    down(at: Point | null): void {
      middle = at && { ...at };
      held = null;
    },
    /** In eighths of a turn clockwise from the right, or null. */
    points: (): number | null => (held === null ? null : held * (8 / ways)),
    held: (): number => (held === null ? 0 : ROUND[held * (8 / ways)]!),
    at(at: Point): void {
      if (!middle) return;
      const dx = (at.x - middle.x) * sensitivity();
      const dy = (at.y - middle.y) * sensitivity();
      const far = Math.hypot(dx, dy);
      // It lets go closer to the middle than it takes hold, or it would flutter there.
      if (far <= (held === null ? SLOP : SLOP / 2)) {
        held = null;
        return;
      }
      const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
      // How far the finger is from the direction held, the short way round.
      const off = held === null ? 360 : Math.abs(((angle - held * apart + 540) % 360) - 180);
      if (off > apart / 2 + TURN) held = (Math.round(angle / apart) + ways) % ways;
      if (far <= reach) return;
      const over = (far - reach) / far;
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
  /** The first finger is a stick with this many directions. */
  stick?: StickWays;
  /** With automatic fire off, a tap attacks once. */
  tapAttack?: boolean;
  /** With `stick`: the second finger aims, and uses button 2 when it lifts without aiming. */
  aims?: boolean;
}): TouchControls & { firing(): boolean; takeAttack(): boolean; aim(): number | null } {
  const { reach, settings } = options;
  const fly = createStick(options);
  const stick = options.stick
    ? createFingerStick(options.stick, () => settings().sensitivity)
    : null;
  /** The finger that steers. When it lifts, the second one does not take over. */
  let first: First | null = null;
  let second: number | null = null;
  const aimStick = options.aims ? createFingerStick(8, () => settings().sensitivity) : null;
  /** Where the second finger points, or pointed last before it came back to its middle. */
  let aimed: number | null = null;
  let target: Point | null = null;
  let lastShip: Point | null = null;
  /** When a tap ended that may be the first of two. */
  let tapped: number | null = null;
  let press = false;
  let fire = true;
  let attack = false;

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
        stick?.down(at);
      } else if (second === null) {
        second = id;
        first.canTap = false;
        aimed = null;
        // It may still slide, to aim.
        if (aimStick) aimStick.down(at);
        else press = true;
      }
    },
    move(id, at) {
      if (second === id && aimStick) {
        aimStick.at(at);
        aimed = aimStick.points() ?? aimed;
      }
      if (first?.id !== id) return;
      first.at = at;
      stick?.at(at);
      const { from } = first.pull;
      if (Math.hypot(at.x - from.x, at.y - from.y) > SLOP) first.canTap = false;
    },
    up(id, time, cancelled = false) {
      if (second === id) {
        second = null;
        if (aimStick && aimed === null && !cancelled) press = true;
        aimed = null;
      }
      if (first?.id !== id) return;
      const held = time - first.since;
      if (first.canTap && !cancelled && held >= TAP_MIN_MS && held <= TAP_MAX_MS) {
        if (first.again) fire = !fire;
        else {
          tapped = time;
          // At once: when a second tap follows, one attack more does no harm.
          if (!fire && options.tapAttack) attack = true;
        }
      }
      // A flick can be over before a frame has seen it.
      if (!cancelled && lastShip) follow(lastShip);
      first = null;
      stick?.down(null);
    },
    steer(ship, _time, _ground, step) {
      if (stick) return stick.held();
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
      const held = fly(ship, target, step);
      if (held === null) target = null;
      return held ?? 0;
    },
    takeBomb() {
      const wanted = press;
      press = false;
      return wanted;
    },
    firing: () => fire,
    aim() {
      const points = options.aims ? (aimed ?? stick?.points() ?? null) : null;
      return points === null ? null : (points + 2) % 8;
    },
    takeAttack() {
      const wanted = attack;
      attack = false;
      return wanted;
    },
  };
}
