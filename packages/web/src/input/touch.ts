import { BUTTON_BITS } from "./buttons";

/**
 * One-player touch controls (T76): drag or tap to move the ship, press with a
 * second finger for a bomb. Pure state, no DOM and no clock of its own, so the
 * gestures are unit-tested frame by frame.
 *
 * Every position is in game pixels, x to the right and y down, with (0, 0) at
 * the picture's top left. The game only has an 8-way stick, so the controls keep
 * a target point and hold the directions that lead the real ship there.
 */

export interface Point {
  x: number;
  y: number;
}

export interface Bounds {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface TouchSettings {
  /** Game pixels the ship moves per game pixel the finger moves. */
  sensitivity: number;
  /** Share of the ship's own top speed, up to 1. The game sets that speed. */
  speed: number;
}

/** A second finger this soon after the first makes both one gesture. */
export const TWO_FINGER_MS = 50;
/** Shorter contacts are accidental; longer ones are not taps. */
const TAP_MIN_MS = 20;
const TAP_MAX_MS = 300;
/** How far a finger may wander before it is dragging. */
const SLOP = 5;
/** A drag that starts on the ship lifts it this far above the finger. */
const FINGER_CLEARANCE = 40;
/** Close enough: the ship moves up to two pixels per frame. */
const ARRIVED = 1;
/** Frames in which a slowed ship with a slow stick moves and waits once. */
const BURST = 10;

export interface TouchControls {
  down(id: number, at: Point, time: number): void;
  move(id: number, at: Point): void;
  /** `cancelled` when the system took the touch away: never a tap. */
  up(id: number, time: number, cancelled?: boolean): void;
  /**
   * The direction bits for this frame. `ship` is null while there is no ship to
   * steer; the next one starts without the old one's target.
   * `ground` is where the ground is, modulo 256, if driving scrolls it.
   */
  steer(ship: Point | null, time: number, ground?: Point): number;
  /** True once per bomb gesture. */
  takeBomb(): boolean;
}

interface Drag {
  id: number;
  since: number;
  /** Where the finger's travel is measured from. */
  from: Point;
  /** Where the ship was then; null until the finger starts dragging. */
  ship: Point | null;
  slop: number;
  canTap: boolean;
}

const clamp = (value: number, low: number, high: number): number =>
  Math.min(high, Math.max(low, value));

export function createTouchControls(options: {
  /** Where the ship can go. */
  reach: Bounds;
  /** The picture; a tap outside it is not a place to fly to. */
  picture: Bounds;
  settings: () => TouchSettings;
  /** This close to the target counts as there. */
  near?: number;
  /** The game moves the ship from the second frame of a direction on. */
  slowStick?: boolean;
}): TouchControls {
  const { reach, picture, settings, near = ARRIVED, slowStick = false } = options;
  /** At most two; further fingers do not count. */
  const fingers = new Map<number, Point>();
  let drag: Drag | null = null;
  /** The finger was already steering when the second one came down. */
  let resumeDrag = false;
  let target: Point | null = null;
  /** A finished tap, held back until it cannot be half of a two-finger press. */
  let tap: { at: Point; due: number } | null = null;
  let bomb = false;
  let step = 0;
  let lastShip: Point | null = null;
  let lastGround: Point | undefined;
  /** The target is a place on the ground, not one under a finger. */
  let onGround = false;

  const begin = (id: number, at: Point, time: number, more: Partial<Drag> = {}): void => {
    drag = { id, since: time, from: at, ship: null, slop: SLOP, canTap: true, ...more };
  };

  /** Move the target along with the finger. */
  const follow = (ship: Point): void => {
    const finger = drag && fingers.get(drag.id);
    if (!drag || !finger) return;
    const dx = finger.x - drag.from.x;
    const dy = finger.y - drag.from.y;
    if (!drag.ship) {
      if (Math.hypot(dx, dy) <= drag.slop) return;
      // Not after a bomb: that must leave the ship where it is.
      const covered =
        drag.canTap &&
        Math.abs(ship.x - drag.from.x) < FINGER_CLEARANCE / 2 &&
        Math.abs(ship.y - drag.from.y) < FINGER_CLEARANCE;
      drag.ship = { x: ship.x, y: covered ? drag.from.y - FINGER_CLEARANCE : ship.y };
    }
    const { sensitivity } = settings();
    const x = drag.ship.x + dx * sensitivity;
    const y = drag.ship.y + dy * sensitivity;
    target = {
      x: clamp(x, reach.left, reach.right),
      y: clamp(y, reach.top, reach.bottom),
    };
    onGround = false;
    // Travel past the edge is forgotten, so turning back answers at once.
    drag.ship.x += target.x - x;
    drag.ship.y += target.y - y;
  };

  return {
    down(id, at, time) {
      if (fingers.size >= 2 || fingers.has(id)) return;
      fingers.set(id, at);
      if (fingers.size === 2) {
        bomb = true;
        resumeDrag = drag?.ship != null;
        // The ship holds still; a tap's target waits until the fingers lift.
        if (resumeDrag) target = null;
        drag = null;
        return;
      }
      if (tap && time < tap.due) {
        // The first finger was already up again when the second one landed.
        tap = null;
        bomb = true;
        begin(id, at, time, { canTap: false });
        return;
      }
      begin(id, at, time);
    },
    move(id, at) {
      if (fingers.has(id)) fingers.set(id, at);
    },
    up(id, time, cancelled = false) {
      const at = fingers.get(id);
      if (!at) return;
      if (fingers.size === 2) {
        fingers.delete(id);
        const [rest] = fingers;
        if (rest) begin(rest[0], rest[1], time, { canTap: false, slop: resumeDrag ? 0 : SLOP });
        return;
      }
      if (drag && !drag.ship && !cancelled) {
        const held = time - drag.since;
        const still = Math.hypot(at.x - drag.from.x, at.y - drag.from.y) <= drag.slop;
        const inside =
          at.x >= picture.left &&
          at.x <= picture.right &&
          at.y >= picture.top &&
          at.y <= picture.bottom;
        if (!still && lastShip) follow(lastShip);
        else if (drag.canTap && inside && held >= TAP_MIN_MS && held <= TAP_MAX_MS) {
          tap = { at, due: drag.since + TWO_FINGER_MS };
        }
      }
      // Otherwise it would drive on towards the edge of the picture for ever.
      if (lastGround && drag?.ship) target = null;
      fingers.delete(id);
      drag = null;
    },
    steer(ship, time, ground) {
      lastShip = ship;
      if (ground && lastGround && target && onGround) {
        const moved = (now: number, before: number): number => ((now - before) << 24) >> 24;
        target.x += moved(ground.x, lastGround.x);
        target.y += moved(ground.y, lastGround.y);
      }
      lastGround = ground;
      if (!ship) {
        target = null;
        tap = null;
        const held = drag && fingers.get(drag.id);
        if (drag && held) {
          drag.from = held;
          drag.ship = null;
          drag.canTap = false;
        }
        return 0;
      }
      if (tap && time >= tap.due) {
        target = {
          x: clamp(tap.at.x, reach.left, reach.right),
          y: clamp(tap.at.y, reach.top, reach.bottom),
        };
        tap = null;
        onGround = true;
      }
      if (fingers.size === 2) return 0;
      if (drag && time - drag.since >= TWO_FINGER_MS) {
        // Pressing again takes over from a tap.
        if (drag.canTap && !drag.ship) target = null;
        follow(ship);
      }
      if (!target) return 0;
      const dx = target.x - ship.x;
      const dy = target.y - ship.y;
      if (Math.abs(dx) <= near && Math.abs(dy) <= near) {
        target = null;
        return 0;
      }
      const { speed } = settings();
      if (slowStick) {
        // Single frames would not count, so a slower ship moves in short bursts.
        step = (step + 1) % BURST;
        if (speed < 1 && step > Math.round(speed * BURST)) return 0;
      } else {
        step += speed;
        if (step < 1) return 0;
        step %= 1;
      }
      return (
        (dx < -near ? BUTTON_BITS.left : dx > near ? BUTTON_BITS.right : 0) |
        (dy < -near ? BUTTON_BITS.up : dy > near ? BUTTON_BITS.down : 0)
      );
    },
    takeBomb() {
      const wanted = bomb;
      bomb = false;
      return wanted;
    },
  };
}
