import { CoreCapabilityError } from "../core/errors";
import type { Core } from "../core/types";
import { BUTTON_BITS } from "../input/buttons";
import type { Bounds, Point, TouchControls } from "../input/touch";
import type { Pacer } from "../netplay/pacer";
import { createEnemyHold, type HoldCore, type PlayerMemory } from "./enemy-hold";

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
  /** Games paid for and not started yet. */
  credits: number;
}

export interface TouchGameMap {
  picture: Bounds;
  /** Where the ship can go. */
  reach: Bounds;
  read(core: Pick<Core, "readMemory">): TouchGameState;
  /** What belongs to the player, so that the enemies can be slower. */
  player: PlayerMemory;
}

/** Raiden keeps everything that moves in records of this size, player 1 first. */
const RECORDS = 0x11ba;
const RECORD_SIZE = 0x70;
/** The camera, which follows the ship sideways. */
const CAMERA = RECORDS + 3 * RECORD_SIZE;
/** Player 1's shots, missiles and bombs: these records, with the last. */
const FIRST_SHOT = 28;
const LAST_SHOT = 64;
const SCROLL_Y = 0xd4e;

/**
 * In a record: 0 flags, 2 and 4 the place in the world, 0xa the kind (in the
 * ship's, which way it leans), 0xc the hits left in it, 0x14 the routine that
 * runs it. The world scrolls up under the ship, so without the enemies' step the
 * ship and its shots must not take that part along.
 */
const keepPlayer: PlayerMemory["keep"] = (before, after, held) => {
  const word = (ram: Uint8Array, addr: number): number => ram[addr]! | (ram[addr + 1]! << 8);
  const put = (addr: number, value: number): void => {
    held[addr] = value & 0xff;
    held[addr + 1] = (value >> 8) & 0xff;
  };
  const same = (record: number, fields: number[]): boolean =>
    fields.every((at) => word(before, record + at) === word(after, record + at));
  const scrolled = word(after, SCROLL_Y) - word(before, SCROLL_Y);

  // Not when it was hit or is out of the player's hands.
  if (same(RECORDS, [0, 0x14]) && before[RECORDS + 0xa] !== 0 && after[RECORDS + 0xa] !== 0) {
    put(RECORDS + 2, word(after, RECORDS + 2));
    put(RECORDS + 4, word(after, RECORDS + 4) - scrolled);
    put(CAMERA + 2, word(after, CAMERA + 2));
  }
  for (let i = FIRST_SHOT; i <= LAST_SHOT; i += 1) {
    const shot = RECORDS + i * RECORD_SIZE;
    // Not a bomb: at the enemies' pace it does them all of its damage.
    if (word(before, shot) === 0 || before[shot + 0xb] !== 1) continue;
    // One that hit something waits, and hits it when the enemies move too.
    if (!same(shot, [0, 0xa, 0xc, 0x14])) continue;
    held.set(after.subarray(shot, shot + RECORD_SIZE), shot);
    put(shot + 4, word(after, shot + 4) - scrolled);
  }
};

/**
 * Raiden (`seibu/raiden.cpp`, set `raiden`), main CPU work RAM, found by moving
 * the ship and comparing. Words are little-endian. The world is wider than the
 * screen, so the ship's place in it needs the scroll position taken off.
 */
const RAIDEN: TouchGameMap = {
  picture: { left: 0, right: 224, top: 0, bottom: 256 },
  reach: { left: 12, right: 212, top: 24, bottom: 240 },
  player: { ramSize: 0x7000, sprites: { addr: 0x7000, size: 0x1000 }, keep: keepPlayer },
  read(core) {
    const words = (addr: number, count: number): number[] => {
      const bytes = core.readMemory!(":maincpu", "program", addr, count * 2);
      return Array.from({ length: count }, (_, i) => bytes[i * 2]! | (bytes[i * 2 + 1]! << 8));
    };
    const signed = (word: number): number => (word << 16) >> 16;
    // Bit 0 of the flags: player 1 is in the game. The sixth word is 0 while the
    // ship explodes. The demo has a player 1 too; 0xba9 is 2 during it.
    const [flags, x, y, , , moving] = words(RECORDS, 6) as [
      number, number, number, number, number, number,
    ];
    const [scrollX, scrollY] = words(SCROLL_Y - 2, 2) as [number, number];
    const playing = (flags & 1) !== 0 && (words(0xba9, 1)[0]! & 0xff) === 0;
    return {
      playing,
      ship:
        playing && (moving & 0xff) !== 0
          ? { x: signed(x - scrollX) - 16, y: 256 - signed(y - scrollY) }
          : null,
      credits: words(0x404, 1)[0]! & 0xff,
    };
  },
};

/** Games that can be played by touch, by MAME driver. */
export const TOUCH_GAMES: Readonly<Record<string, TouchGameMap>> = { raiden: RAIDEN };

export type TouchPhase = "ready" | "starting" | "playing";

/** Frames a button is held for the game to notice it. */
const PRESS = 4;
/** Between two coins, and between two presses of Start. */
const PRESS_EVERY = 30;
const GIVE_UP = 1200;
/** Let a lost game be seen before it continues by itself. */
const AFTER_GAME = 90;

export interface TouchGame {
  /** Run the frames that are due; `buttons` come from a keyboard or gamepad. */
  tick(buttons: number): void;
  /** Insert a coin; one inserted while the game is held still goes in after. */
  coin(): void;
  /** Press Start until the game runs. Needs a coin first. */
  start(): void;
  /** Hold a running game still, e.g. while the menu is open. */
  pause(on: boolean): void;
}

export function createTouchGame(deps: {
  core: HoldCore;
  map: TouchGameMap;
  controls: TouchControls;
  pacer: Pacer;
  now: () => number;
  /** The phase or the number of credits changed. */
  onChange: (phase: TouchPhase, credits: number) => void;
  /** Pay for and start the next game when one is lost. */
  autoContinue: () => boolean;
  /** How fast everything but the player goes, 1 for the arcade machine's speed. */
  enemySpeed: () => number;
  /** The buttons the game was given. */
  onButtons?: (mask: number) => void;
}): TouchGame {
  const { core, map, controls, pacer } = deps;
  let frame = 0;
  let phase: TouchPhase = "ready";
  /** Frames since the phase began. */
  let age = 0;
  /** A game was just lost, so the next one may continue it. */
  let lost = false;
  let bombFrames = 0;
  const runPlayerOnly = createEnemyHold(core, map.player);
  /** The part of a frame that the enemies are owed. */
  let enemies = 0;
  /** Frames the player had, with those that the enemies missed. */
  let rhythm = 0;
  let paused = false;
  /** In the game, and still to be inserted. */
  let credits = 0;
  let coins = 0;
  /** The coin going in now, in frames, and whether the game has counted it. */
  let coin: { age: number; counted: boolean } | null = null;

  const report = (): void => deps.onChange(phase, credits + coins);

  const enter = (next: TouchPhase): void => {
    phase = next;
    age = 0;
    report();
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

  /** The coin button for this frame. */
  const insertCoins = (): number => {
    // One that did not count, because the game was still loading, goes again.
    if (coin && coin.age >= PRESS_EVERY) coin = null;
    if (!coin && coins > 0) coin = { age: 0, counted: false };
    if (!coin) return 0;
    coin.age += 1;
    return coin.age <= PRESS ? BUTTON_BITS.coin : 0;
  };

  const run = (buttons: number): void => {
    const state = look();
    if (!state) return;
    if (state.credits !== credits) {
      if (coin && !coin.counted && state.credits > credits) {
        coin.counted = true;
        coins -= 1;
      }
      credits = state.credits;
      report();
    }
    if (state.playing !== (phase === "playing") && (state.playing || phase === "playing")) {
      lost = !state.playing;
      enter(state.playing ? "playing" : "ready");
    }
    if (phase === "ready" && lost && age === AFTER_GAME && deps.autoContinue()) {
      if (credits + coins === 0) coins = 1;
      enter("starting");
    }
    rhythm += 1;
    let mask = buttons | controls.steer(state.ship, deps.now());
    if (controls.takeBomb() && state.ship) bombFrames = PRESS;
    if (phase === "playing") {
      enemies += deps.enemySpeed();
      // The margin is for sums like 0.1 + 0.2.
      if (enemies < 0.999) {
        runPlayerOnly(frame, mask);
        return;
      }
      enemies = Math.max(0, enemies - 1);
    }
    mask |= insertCoins();
    if (phase === "starting") {
      if (coins === 0 && !coin && age % PRESS_EVERY >= PRESS_EVERY - PRESS) mask |= BUTTON_BITS.start;
      if (age >= GIVE_UP) {
        lost = false;
        enter("ready");
      }
    } else if (state.ship) {
      // Raiden fires once per press, so automatic fire is quick tapping.
      if (rhythm % 4 < 2) mask |= BUTTON_BITS.b1;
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
      if (paused && phase === "playing") {
        pacer.reset();
        return;
      }
      const due = pacer.due();
      for (let i = 0; i < due; i += 1) run(buttons);
      pacer.consume(due);
    },
    coin() {
      coins += 1;
      report();
    },
    start() {
      if (phase === "ready" && credits + coins > 0) enter("starting");
    },
    pause(on) {
      paused = on;
    },
  };
}
