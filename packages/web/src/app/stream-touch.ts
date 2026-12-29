import { CoreCapabilityError } from "../core/errors";
import type { Core } from "../core/types";
import type { Point, TouchControls } from "../input/touch";
import {
  createGameControls,
  createTouchMatchPlayer,
  type TouchMatchPlayer,
  type TouchPhase,
} from "./touch-game";
import type { TouchGameMap } from "./touch-maps";
import type { TouchView, TouchViewSettings } from "./touch-view";

/**
 * Finger controls in stream play (T83). Only the host runs the game, so only it
 * knows where the ships are: it steers for every phone. A guest's phone sends what
 * its fingers and its Config menu do, and gets back what the menu has to show.
 */

type Settings = Pick<TouchViewSettings, "sensitivity" | "speed" | "autoContinue">;

/** From a guest's phone. Places are in game pixels, times on the phone's clock. */
export type TouchMessage =
  | ({ t: "settings" } & Settings)
  | { t: "down"; id: number; at: Point; time: number }
  | { t: "move"; id: number; at: Point }
  | { t: "up"; id: number; time: number; cancelled: boolean }
  | { t: "coin" }
  | { t: "start" };

/** To a guest's phone. */
export interface TouchReport {
  t: "state";
  phase: TouchPhase;
  credits: number;
  missing: number;
  /** Automatic fire, in a game where it can be off. */
  firing?: boolean;
}

/** Fingers this close together are one gesture, such as a double tap. */
const PAUSE_MS = 1000;

const PHASES: readonly unknown[] = ["ready", "continuing", "starting", "playing", "asked"];

const isNumber = (value: unknown): value is number => Number.isFinite(value);

const isPoint = (value: unknown): value is Point => {
  const point = value as Partial<Point> | null | undefined;
  return isNumber(point?.x) && isNumber(point.y);
};

/** A guest's message, or null when it is not one. */
export function readTouchMessage(data: unknown): TouchMessage | null {
  if (typeof data !== "object" || data === null) return null;
  const { t, id, at, time, cancelled, sensitivity, speed, autoContinue } = data as Record<
    string,
    unknown
  >;
  switch (t) {
    case "settings":
      if (!isNumber(sensitivity) || !isNumber(speed)) return null;
      return {
        t,
        sensitivity: Math.min(3, Math.max(0.5, sensitivity)),
        speed: Math.min(1, Math.max(0.3, speed)),
        autoContinue: autoContinue === true,
      };
    case "down":
      return isNumber(id) && isPoint(at) && isNumber(time) ? { t, id, at, time } : null;
    case "move":
      return isNumber(id) && isPoint(at) ? { t, id, at } : null;
    case "up":
      return isNumber(id) && isNumber(time) ? { t, id, time, cancelled: cancelled === true } : null;
    case "coin":
    case "start":
      return { t };
    default:
      return null;
  }
}

/** What the host says about the guest's game, or null when it is not that. */
export function readTouchReport(data: unknown): TouchReport | null {
  if (typeof data !== "object" || data === null) return null;
  const { t, phase, credits, missing, firing } = data as Record<string, unknown>;
  if (t !== "state" || !PHASES.includes(phase) || !isNumber(credits) || !isNumber(missing)) {
    return null;
  }
  return {
    t,
    phase: phase as TouchPhase,
    credits,
    missing,
    ...(typeof firing === "boolean" ? { firing } : {}),
  };
}

export interface StreamTouch {
  /** The host's own phone plays too. Returns its controls and menu. */
  addSelf(
    slot: number,
    settings: () => Settings,
    onChange: TouchView["show"],
  ): { controls: TouchControls; player: TouchMatchPlayer };
  /** A message from the guest in `slot`; the first one makes it a finger player. */
  receive(slot: number, data: unknown): void;
  drop(slot: number): void;
  /** The buttons of `slot` for `frame`, the next one to run. */
  buttons(slot: number, frame: number, held: number): number;
}

/** The host's side: one set of finger controls for each phone. */
export function createStreamTouch(deps: {
  core: Pick<Core, "readMemory">;
  map: TouchGameMap;
  now: () => number;
  send: (slot: number, report: TouchReport) => void;
}): StreamTouch {
  const { core, map, now, send } = deps;
  const players = new Map<
    number,
    { controls: TouchControls; player: TouchMatchPlayer; settings: Settings }
  >();
  let next = 0;

  const add = (
    slot: number,
    settings: () => Settings,
    onChange: TouchView["show"],
  ) => {
    const controls = createGameControls(map, settings);
    const player = createTouchMatchPlayer({
      core,
      map,
      controls,
      now,
      slot: () => slot,
      nextFrame: () => next,
      autoContinue: () => settings().autoContinue,
      onChange,
    });
    return { controls, player };
  };

  /**
   * The phones' clocks: what to add for ours. Set by the first finger after a pause, so
   * that two taps are as far apart here as on the phone. `last` is on the phone's clock.
   */
  const offsets = new Map<number, { add: number; last: number }>();
  const ourTime = (slot: number, time: number): number => {
    const known = offsets.get(slot);
    if (!known) return time;
    known.last = time;
    return time + known.add;
  };
  const fingers = new Map<number, Set<number>>();

  return {
    addSelf(slot, settings, onChange) {
      const made = add(slot, settings, onChange);
      players.set(slot, { ...made, settings: settings() });
      return made;
    },
    receive(slot, data) {
      const message = readTouchMessage(data);
      if (!message) return;
      if (message.t === "settings") {
        const { sensitivity, speed, autoContinue } = message;
        const known = players.get(slot);
        if (known) {
          Object.assign(known.settings, { sensitivity, speed, autoContinue });
          return;
        }
        const settings = { sensitivity, speed, autoContinue };
        const report: TouchView["show"] = (phase, credits, missing, firing) =>
          send(slot, {
            t: "state",
            phase,
            credits,
            missing,
            ...(firing === undefined ? {} : { firing }),
          });
        players.set(slot, { ...add(slot, () => settings, report), settings });
        fingers.set(slot, new Set());
        // The game has begun for this phone, which shows its controls now.
        report("ready", 0, 1);
        return;
      }
      const known = players.get(slot);
      const down = fingers.get(slot);
      if (!known || !down) return;
      const { controls, player } = known;
      switch (message.t) {
        case "down":
          // Between two fingers the phone's own clock counts, not the network's.
          if (down.size === 0 && !(message.time - (offsets.get(slot)?.last ?? -Infinity) < PAUSE_MS)) {
            offsets.set(slot, { add: now() - message.time, last: message.time });
          }
          down.add(message.id);
          controls.down(message.id, message.at, ourTime(slot, message.time));
          return;
        case "move":
          controls.move(message.id, message.at);
          return;
        case "up":
          down.delete(message.id);
          controls.up(message.id, ourTime(slot, message.time), message.cancelled);
          return;
        case "coin":
          player.coin();
          return;
        case "start":
          player.start();
      }
    },
    drop(slot) {
      players.delete(slot);
      offsets.delete(slot);
      fingers.delete(slot);
    },
    buttons(slot, frame, held) {
      const known = players.get(slot);
      if (!known) return held;
      next = frame;
      try {
        return known.player.buttons(frame, held);
      } catch (error) {
        // An old core without readable memory must not stop the game for everyone.
        if (!(error instanceof CoreCapabilityError)) throw error;
        players.delete(slot);
        return held;
      }
    },
  };
}
