import { CoreCapabilityError } from "../core/errors";
import type { Core } from "../core/types";
import { BUTTON_BITS } from "../input/buttons";
import type { Bounds, Point, TouchControls } from "../input/touch";
import type { Pacer } from "../netplay/pacer";

/**
 * Plays a game alone with touch controls (T76). The core runs one frame at a
 * time, as in an online match, so each frame can be given the buttons that take
 * the ship towards the finger. Where the ship is comes from the game's memory.
 */

/** What the game is doing, as far as the controls care. */
export interface TouchGameState {
  /** A person's game is running, not the demo or a title screen. */
  playing: boolean;
  /** The ship in picture pixels, or null when there is none to steer. */
  ship: Point | null;
}

export interface TouchGameMap {
  picture: Bounds;
  /** Where the ship can go. */
  reach: Bounds;
  read(core: Pick<Core, "readMemory">): TouchGameState;
}

/**
 * Raiden (`seibu/raiden.cpp`, set `raiden`), main CPU work RAM, found by moving
 * the ship and comparing. Words are little-endian. The world is wider than the
 * screen, so the ship's place in it needs the scroll position taken off.
 */
const RAIDEN: TouchGameMap = {
  picture: { left: 0, right: 224, top: 0, bottom: 256 },
  reach: { left: 12, right: 212, top: 24, bottom: 240 },
  read(core) {
    const words = (addr: number, count: number): number[] => {
      const bytes = core.readMemory!(":maincpu", "program", addr, count * 2);
      return Array.from({ length: count }, (_, i) => bytes[i * 2]! | (bytes[i * 2 + 1]! << 8));
    };
    const signed = (word: number): number => (word << 16) >> 16;
    // Bit 0 of the flags: player 1 is in the game. The sixth word is 0 while the
    // ship explodes. The demo has a player 1 too; 0xba9 is 2 during it.
    const [flags, x, y, , , moving] = words(0x11ba, 6) as [
      number, number, number, number, number, number,
    ];
    const [scrollX, scrollY] = words(0xd4c, 2) as [number, number];
    const playing = (flags & 1) !== 0 && (words(0xba9, 1)[0]! & 0xff) === 0;
    return {
      playing,
      ship:
        playing && (moving & 0xff) !== 0
          ? { x: signed(x - scrollX) - 16, y: 256 - signed(y - scrollY) }
          : null,
    };
  },
};

/** Games that can be played by touch, by MAME driver. */
export const TOUCH_GAMES: Readonly<Record<string, TouchGameMap>> = { raiden: RAIDEN };

export type TouchPhase = "ready" | "starting" | "playing";

/** Frames a button is held for the game to notice it. */
const PRESS = 4;
/** Between two presses of Start. */
const START_EVERY = 30;
/** Another coin when the first one came before the game was ready for it. */
const COIN_EVERY = 300;
const GIVE_UP = 1200;
/** Taps right after a lost game were meant for the ship. */
const AFTER_GAME = 90;

export interface TouchGame {
  /** Run the frames that are due; `buttons` come from a keyboard or gamepad. */
  tick(buttons: number): void;
  /** Insert a coin and press Start, unless a game is running. */
  start(): void;
  bomb(): void;
  /** Hold the game still, e.g. while the settings are open. */
  pause(on: boolean): void;
}

export function createTouchGame(deps: {
  core: Pick<Core, "step" | "readMemory">;
  map: TouchGameMap;
  controls: TouchControls;
  pacer: Pacer;
  now: () => number;
  onPhase: (phase: TouchPhase) => void;
  /** The buttons the game was given. */
  onButtons?: (mask: number) => void;
}): TouchGame {
  const { core, map, controls, pacer } = deps;
  let frame = 0;
  let phase: TouchPhase = "ready";
  /** Frames since the phase began. */
  let age = AFTER_GAME;
  let bombFrames = 0;
  let paused = false;

  const enter = (next: TouchPhase): void => {
    phase = next;
    age = 0;
    deps.onPhase(next);
  };

  const look = (): TouchGameState | null => {
    try {
      return map.read(core);
    } catch (error) {
      if (error instanceof CoreCapabilityError) throw error;
      // MAME is still loading the game, so there is no memory to read.
      return null;
    }
  };

  const run = (buttons: number): void => {
    const state = look();
    if (!state) return;
    if (state.playing !== (phase === "playing") && (state.playing || phase === "playing")) {
      enter(state.playing ? "playing" : "ready");
    }
    let mask = buttons | controls.steer(state.ship, deps.now());
    if (controls.takeBomb() && state.ship) bombFrames = PRESS;
    if (phase === "starting") {
      if (age % COIN_EVERY < PRESS) mask |= BUTTON_BITS.coin;
      else if (age % START_EVERY >= START_EVERY - PRESS) mask |= BUTTON_BITS.start;
      if (age >= GIVE_UP) enter("ready");
    } else if (state.ship) {
      // Raiden fires once per press, so automatic fire is quick tapping.
      if (frame % 4 < 2) mask |= BUTTON_BITS.b1;
      if (bombFrames > 0) mask |= BUTTON_BITS.b2;
    }
    if (bombFrames > 0) bombFrames -= 1;
    core.step(frame, [mask, 0, 0, 0]);
    deps.onButtons?.(mask);
    frame += 1;
    age += 1;
  };

  return {
    tick(buttons) {
      if (paused) return;
      const due = pacer.due();
      for (let i = 0; i < due; i += 1) run(buttons);
      pacer.consume(due);
    },
    start() {
      if (phase === "ready" && age >= AFTER_GAME) enter("starting");
    },
    bomb() {
      bombFrames = PRESS;
    },
    pause(on) {
      paused = on;
      pacer.reset();
    },
  };
}
