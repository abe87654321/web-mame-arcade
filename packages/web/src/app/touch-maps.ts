import type { Core } from "../core/types";
import type { Bounds, Point } from "../input/touch";
import type { StickWays } from "../input/touch-actions";
import type { PlayerMemory } from "./enemy-hold";

/**
 * Where each touch game (T76) keeps its ship, lives and credits. All of it is main
 * CPU work RAM and was found by playing the real game and comparing.
 */

/** What the game is doing, as far as the controls care. */
export interface TouchGameState {
  /** A person's game is running, not the demo or a title screen. */
  playing: boolean;
  /** The ship in picture pixels, or null when there is none to steer. */
  ship: Point | null;
  /** Games paid for and not started yet. */
  credits: number;
  /**
   * How far the ground has moved on the screen, modulo 256, in a game where driving
   * scrolls it. Then a tapped place moves along, and a lifted finger stops the drag.
   */
  ground?: Point;
  /** The most the ship moves in one frame now, in a game where it gets faster. */
  step?: number;
  /** The game is over and waits for the players to enter their names. */
  naming?: boolean;
  /** This player lost the last life, and Start takes one of the partner's. */
  asks?: boolean;
  /** With `stick`, in place of `ship`: this player's tank or soldier is on the field. */
  drives?: boolean;
  /** With `runAttack`: he stands on the ground, where an attack stops him. */
  grounded?: boolean;
  /**
   * The last life is lost and the game counts down, until this player pays one coin and
   * presses their own Start. Not `playing` meanwhile.
   */
  offers?: boolean;
  /** With `aims`: where the gun points, in eighths of a turn clockwise from up. */
  aim?: number;
  /** Automatic fire holds button 1: it is slower, and in a tank every shell costs a grenade. */
  holdFire?: boolean;
}

/**
 * What a second finger does, per game: a `touch.second.*` dictionary key the
 * view resolves through its translator, so the hint stays in the page's
 * language.
 */
export type TouchSecond =
  | "bomb"
  | "grenade"
  | "tailGun"
  | "groundBomb"
  | "grenadeUp"
  | "jump"
  | "grenadeTank";

export interface TouchGameMap {
  picture: Bounds;
  /** Width by height of the picture as MAME shows it; 3/4 if not given. */
  aspect?: number;
  /** Where the ship can go. */
  reach: Bounds;
  /** The game as player `slot` (from 0) has it. */
  read(core: Pick<Core, "readMemory">, slot: number): TouchGameState;
  /** What belongs to player 1, so that the enemies can be slower. */
  player?: PlayerMemory;
  /** What a second finger does, for the hint; not every game has a second button. */
  second?: TouchSecond;
  /** The most the ship moves in one frame, in picture pixels; 2 if not given. */
  step?: number;
  /** This close to the target counts as there; 1 if not given. */
  near?: number;
  /** A direction counts from its second frame on, and shows a frame later. */
  slowStick?: boolean;
  /** Player 2 cannot join a game: player 1's Start is for one player, player 2's for both. */
  turns?: boolean;
  /** Player 2's Start begins a game for two, or joins player 1's. */
  pair?: boolean;
  /**
   * A double tap turns automatic fire off and on, a tap does not move the ship, and
   * a second finger does not stop it (`input/touch-actions.ts`).
   */
  doubleTap?: boolean;
  /**
   * With `doubleTap`: the finger is a stick with this many directions, not a place to
   * go to, and `read` needs no `ship`.
   */
  stick?: StickWays;
  /** With `doubleTap`: button 1 is an attack, and a tap makes one while automatic fire is off. */
  tapAttack?: boolean;
  /** An attack stops the player, so there is one in this many frames while they run. */
  runAttack?: number;
  /**
   * With `stick`: buttons 5 and 6 turn the gun apart from running. It follows the first
   * finger, or a second one that slides; that one uses button 2 only as a tap.
   */
  aims?: boolean;
  /** Credits for one coin of each player; 1 if not given. */
  coinPays?: readonly number[];
}

type Reader = Pick<Core, "readMemory">;

const bytes = (core: Reader, addr: number, count: number): Uint8Array =>
  core.readMemory!(":maincpu", "program", addr, count);
const byte = (core: Reader, addr: number): number => bytes(core, addr, 1)[0]!;
/** A little-endian word. */
const word = (core: Reader, addr: number): number => {
  const [low, high] = bytes(core, addr, 2) as unknown as [number, number];
  return low | (high << 8);
};
/** A big-endian word. */
const wordBE = (core: Reader, addr: number): number => {
  const [high, low] = bytes(core, addr, 2) as unknown as [number, number];
  return low | (high << 8);
};
const signed = (value: number): number => (value << 16) >> 16;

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
  player: { ram: { addr: 0, size: 0x7000 }, sprites: { addr: 0x7000, size: 0x1000 }, keep: keepPlayer },
  second: "bomb",
  read(core, slot) {
    const record = RECORDS + slot * RECORD_SIZE;
    // Bit 0 of the flags: the player is in the game. The demo has players too, but
    // 0x40a, the step of the title screens, is 0 only in a real game.
    const playing = (byte(core, record) & 1) !== 0 && byte(core, 0x40a) === 0;
    // The kind is 0 while the ship explodes.
    const flying = playing && byte(core, record + 0xa) !== 0;
    return {
      playing,
      ship: flying
        ? {
            x: signed(word(core, record + 2) - word(core, SCROLL_Y - 2)) - 16,
            y: 256 - signed(word(core, record + 4) - word(core, SCROLL_Y)),
          }
        : null,
      credits: byte(core, 0x404),
    };
  },
};

/** Raiden II's work RAM starts here, and so do the numbers below. */
const R2_RAM = 0x800;
const R2_SHIP = 0xd6c - R2_RAM;
const R2_CAMERA = 0x836 - R2_RAM;
const R2_SCROLL = 0x83a - R2_RAM;
/** Both players' shots and missiles, each of this size. */
const R2_SHOTS = 0x5290 - R2_RAM;
const R2_LAST_SHOT = 0x61e0 - R2_RAM;
const R2_SHOT_SIZE = 0x70;

const keepRaiden2: PlayerMemory["keep"] = (before, after, held) => {
  const at = (ram: Uint8Array, addr: number): number => ram[addr]! | (ram[addr + 1]! << 8);
  const put = (addr: number, value: number): void => {
    held[addr] = value & 0xff;
    held[addr + 1] = (value >> 8) & 0xff;
  };
  const same = (addr: number): boolean => at(before, addr) === at(after, addr);
  const scrolled = at(after, R2_SCROLL) - at(before, R2_SCROLL);
  if (same(R2_SHIP + 6) && (before[R2_SHIP + 7]! & 4) !== 0) {
    put(R2_SHIP + 0xa, at(after, R2_SHIP + 0xa));
    put(R2_SHIP + 0xe, at(after, R2_SHIP + 0xe) - scrolled);
    put(R2_CAMERA, at(after, R2_CAMERA));
  }
  for (let shot = R2_SHOTS; shot <= R2_LAST_SHOT; shot += R2_SHOT_SIZE) {
    // 0 the flags, 0x18 the kind: one that hit something waits for the enemies.
    if (at(before, shot) === 0 || !same(shot) || !same(shot + 0x18)) continue;
    put(shot + 6, at(after, shot + 6));
    put(shot + 0xa, at(after, shot + 0xa) - scrolled);
    put(shot + 0x22, at(after, shot + 0x22));
  }
};

/** Raiden II (`seibu/raiden2.cpp`, set `raiden2`): like Raiden, in a taller picture. */
const RAIDEN2: TouchGameMap = {
  player: {
    ram: { addr: R2_RAM, size: 0xb800 },
    sprites: { addr: 0xc000, size: 0x1000 },
    keep: keepRaiden2,
  },
  picture: { left: 0, right: 240, top: 0, bottom: 320 },
  reach: { left: 14, right: 226, top: 46, bottom: 300 },
  second: "bomb",
  read(core, slot) {
    // The first ship in the air has the first record; byte 0x10 says whose it is.
    const record = [0xd6c, 0xe4c].find(
      (at) => byte(core, at + 0x10) === slot && (byte(core, at + 7) & 4) !== 0,
    );
    // 0x9d6f counts the players who paid; the demo has none.
    const playing = byte(core, 0x9d6f) !== 0 && byte(core, 0x9eee + slot * 0x3e) !== 0;
    return {
      playing,
      ship: playing && record !== undefined
        ? {
            x: signed(word(core, record + 0xa) - word(core, 0x836)),
            y: 322 - signed(word(core, record + 0xe) - word(core, 0x83a)),
          }
        : null,
      credits: byte(core, 0x9f4c),
    };
  },
};

/** Twin Cobra keeps places on the screen, so nothing scrolls away under the player. */
const keepTwinCobra: PlayerMemory["keep"] = (before, after, held) => {
  /** A record of 0x20 bytes whose words at `fields` did not change. */
  const keep = (record: number, from: number, to: number, fields: number[]): void => {
    for (const field of fields) {
      const at = record + field;
      if (before[at] !== after[at] || before[at + 1] !== after[at + 1]) return;
    }
    held.set(after.subarray(record + from, record + to), record + from);
  };
  // The ship's kind, then its place.
  if (before[0x23] === 0x2e) keep(0x20, 4, 8, [2]);
  // Both players' shots: 0 a counter, 2 the kind, 0x815 to 0x818.
  for (let shot = 0xd00; shot <= 0x1160; shot += 0x20) {
    if (before[shot] === 0 && before[shot + 1] === 0) continue;
    keep(shot, 0, 0x20, [2, 0x1e]);
  }
};

/** Twin Cobra (`toaplan/twincobr.cpp`, set `twincobr`). Places are in 1/128 pixel. */
const TWIN_COBRA: TouchGameMap = {
  player: {
    ram: { addr: 0x30000, size: 0x4000 },
    swapped: true,
    sprites: { addr: 0x40000, size: 0x1000 },
    keep: keepTwinCobra,
  },
  picture: { left: 0, right: 240, top: 0, bottom: 320 },
  reach: { left: 14, right: 226, top: 30, bottom: 300 },
  second: "bomb",
  step: 2.4,
  near: 1.5,
  read(core, slot) {
    const record = 0x30020 + slot * 0x60;
    const kind = wordBE(core, record + 2);
    // 3 is also there before the player has joined.
    const spare = byte(core, 0x31871 + slot * 2);
    const flying = kind === 0x82e || kind === 0x82f;
    const playing = // 4 is a paid game. The demo is 0.
      byte(core, 0x3187b) === 4 && (kind !== 0 || spare === 1 || spare === 2);
    return {
      playing,
      ship:
        playing && flying
          ? {
              x: signed(wordBE(core, record + 4)) / 128,
              y: 320 - signed(wordBE(core, record + 6)) / 128,
            }
          : null,
      credits: byte(core, 0x31735),
    };
  },
};

/** Jackal (`konami/jackal.cpp`, set `jackal`). The gun always fires up the screen. */
const JACKAL: TouchGameMap = {
  picture: { left: 0, right: 224, top: 0, bottom: 240 },
  reach: { left: 14, right: 210, top: 30, bottom: 226 },
  second: "grenade",
  pair: true,
  read(core, slot) {
    const record = 0xad8 + slot * 0x78;
    const kind = byte(core, record + 9);
    const spare = byte(core, 0x1478 + slot * 0x40);
    const playing = byte(core, 0x1cb1) === 1 && (kind === 0x90 || spare !== 0);
    // The low digit of the state is not 0 while the jeep burns or arrives.
    const state = byte(core, record + 0xe);
    return {
      playing,
      ship:
        playing && kind === 0x90 && (byte(core, record + 0xf) & 0xf) === 0 && state !== 0
          ? { x: 225 - byte(core, record + 0xa), y: byte(core, record + 0xc) + 8 }
          : null,
      credits: byte(core, 0x123a),
      // The camera. The picture is turned, so its x goes the other way.
      ground: { x: byte(core, 0x145a), y: -byte(core, 0x1458) },
    };
  },
};

/**
 * Gemini Wing moves the entries of its sprite list: 0 the flags, 2 the picture, 4 to 7 the place.
 * The guns of the tail and their shots stay with the enemies.
 */
const keepGeminiWing: PlayerMemory["keep"] = (before, after, held) => {
  const keep = (entry: number): void => held.set(after.subarray(entry + 4, entry + 8), entry + 4);
  const SHIP = 0xaf8;
  // Bit 2 of the picture number: it explodes.
  const flies = (ram: Uint8Array): boolean =>
    (ram[SHIP + 3]! & 0x40) !== 0 && (ram[SHIP + 2]! & 4) === 0;
  if (flies(before) && flies(after)) keep(SHIP);
  for (let shot = 0xad8; shot < 0xaf0; shot += 8) {
    const same = [0, 2, 3].every((i) => before[shot + i] === after[shot + i]);
    if (same && (before[shot]! & 4) !== 0) keep(shot);
  }
};

/** Gemini Wing (`tecmo/tecmo.cpp`, set `geminij`). The ship is read from its sprite. */
const GEMINI_WING: TouchGameMap = {
  player: {
    ram: { addr: 0xc000, size: 0x1000 },
    sprites: { addr: 0xe800, size: 0x800 },
    keep: keepGeminiWing,
  },
  picture: { left: 0, right: 224, top: 0, bottom: 256 },
  reach: { left: 14, right: 210, top: 40, bottom: 224 },
  second: "tailGun",
  near: 1.5,
  read(core, slot) {
    // Step 7 is a game; the demo is step 4.
    const playing = byte(core, 0xc004) === 7 && byte(core, 0xc303 + slot * 0x40) !== 0;
    const sprite = bytes(core, 0xcaf8 - slot * 8, 6);
    return {
      playing,
      // Bit 2 of the picture number: it explodes.
      ship:
        playing && (sprite[3]! & 0x40) !== 0 && (sprite[2]! & 4) === 0
          ? { x: 223 - sprite[4]!, y: sprite[5]! + 16 }
          : null,
      credits: byte(core, 0xc012),
    };
  },
};

/** Tiger-Heli (`toaplan/slapfght.cpp`, set `tigerh`). Places are in 1/128 pixel. */
const TIGER_HELI: TouchGameMap = {
  picture: { left: 0, right: 240, top: 0, bottom: 280 },
  aspect: 0.79,
  reach: { left: 14, right: 226, top: 30, bottom: 262 },
  second: "bomb",
  step: 1.8,
  slowStick: true,
  turns: true,
  read(core, slot) {
    const playing = byte(core, 0xc228) !== 0;
    // Whose turn it is: 1 or 4. The top bit of the state goes when it is hit.
    const mine = byte(core, 0xc22b) === (slot === 0 ? 1 : 4);
    return {
      playing,
      ship:
        playing && mine && (byte(core, 0xc253) & 0x80) !== 0
          ? { x: word(core, 0xc251) / 128, y: 280 - word(core, 0xc24e) / 128 }
          : null,
      credits: byte(core, 0xc803),
    };
  },
};

/** Gridlee (`bally/gridlee.cpp`). Its trackball coasts, so it cannot stop exactly. */
const GRIDLEE: TouchGameMap = {
  picture: { left: 0, right: 256, top: 0, bottom: 240 },
  aspect: 4 / 3,
  reach: { left: 10, right: 246, top: 100, bottom: 200 },
  step: 2,
  near: 2,
  turns: true,
  read(core, slot) {
    // Lives of the two players; the demo has none.
    const playing = byte(core, 0x438) !== 0 || byte(core, 0x467) !== 0;
    const mine = byte(core, 0x432) === slot;
    return {
      playing,
      ship:
        playing && mine && byte(core, 0x428) === 0xc
          ? { x: byte(core, 0x1c3), y: byte(core, 0x1c2) + 8 }
          : null,
      credits: byte(core, 0x42b),
    };
  },
};

/** Player 1's record in TwinBee, and how far player 2's is behind it. */
const BEE = 0x1ed80;
const BEE_SIZE = 0x300;

/**
 * TwinBee (`konami/nemesis.cpp`, set `twinbee`), found by moving the ship and by
 * reading the program. Places and speed are in 1/256 pixel, words are big-endian.
 * A direction counts when it was held in two frames in a row.
 */
const TWINBEE: TouchGameMap = {
  picture: { left: 0, right: 224, top: 0, bottom: 256 },
  reach: { left: 10, right: 214, top: 40, bottom: 248 },
  second: "groundBomb",
  slowStick: true,
  turns: true,
  doubleTap: true,
  read(core, slot) {
    const record = BEE + slot * BEE_SIZE;
    const started = wordBE(core, 0x1e980);
    // The title screen with a credit is also 1, but nobody has started there.
    const paid = wordBE(core, 0x1e984) === 1 && started !== 0 && started <= 3;
    // Whose lives are left, a bit for each player.
    const playing = paid && wordBE(core, 0x1e982) !== 0;
    // 0 the high scores, 1 a name is typed, 2 the names are done. Step 4 is the end of a game.
    const naming = paid && !playing && wordBE(core, 0x1ea40) === 4 && byte(core, 0x1f630) < 2;
    // 0x51 flies; the others arrive, explode or are gone.
    const flying = playing && byte(core, record) === 0x51;
    return {
      playing,
      ship: flying
        ? { x: wordBE(core, record + 2) / 256 - 24, y: wordBE(core, record + 4) / 256 + 8 }
        : null,
      credits: wordBE(core, 0x1e986),
      // A bell can make it faster.
      step: wordBE(core, record + 0x4e) / 256,
      ...(naming ? { naming: true } : {}),
      // Who has lost the last life, and 0 while the game waits for Start.
      ...(playing && wordBE(core, 0x1ec24) === slot + 1 && wordBE(core, 0x1ec2a) === 0
        ? { asks: true }
        : {}),
    };
  },
};

/**
 * Tank Force (`namco/namcos1.cpp`, set `tankfrce`), found by playing it frame by frame.
 * Both CPUs see this memory through the bank chip, whose addresses these are.
 * A player joins at any time with a coin and Start, and pays only for that one.
 */
const TANK_FORCE: TouchGameMap = {
  picture: { left: 0, right: 288, top: 0, bottom: 224 },
  reach: { left: 0, right: 288, top: 0, bottom: 224 },
  aspect: 4 / 3,
  doubleTap: true,
  stick: 4,
  read(core, slot) {
    const at = (addr: number): number => core.readMemory!(":c117", "program", addr, 1)[0]!;
    // 4 a round, 6 its results, 8 the map before the next one, 0x10 the results when all
    // is lost. No game: 2 the title, 0xa the countdown to continue, 0xc get ready, 0xe the demo.
    const step = at(0x2fc277);
    // Bit 7: the tank is there. The others count the tanks left after this one.
    const tanks = at(0x2fc297 + slot);
    const playing = [4, 6, 8, 0x10].includes(step) && tanks !== 0;
    return {
      playing,
      ship: null,
      // Not while "Round start" or "Game over" is shown: fire would skip the results.
      drives: playing && step === 4 && at(0x2fc278) === 0xa && (tanks & 0x80) !== 0,
      credits: at(0x2fc241),
    };
  },
};

/**
 * Commando (`capcom/commando.cpp`, set `commando`), found by playing it and by reading the
 * program. Two players take turns, and each of them plays with their own buttons.
 */
const COMMANDO: TouchGameMap = {
  picture: { left: 0, right: 224, top: 0, bottom: 256 },
  reach: { left: 0, right: 224, top: 0, bottom: 256 },
  second: "grenadeUp",
  turns: true,
  doubleTap: true,
  stick: 8,
  read(core, slot) {
    // 1 the title and the high scores, 2 the title with a credit, 3 a paid game.
    const playing = byte(core, 0xe000) === 3;
    // 4 is the fighting. The others: a life begins, an area is cleared, 8 the end, 9 a name.
    const step = byte(core, 0xe001);
    // Counts the turns; its lowest bit is the player.
    const mine = playing && (byte(core, 0xe019) & 1) === slot;
    // Two decimal digits.
    const credits = byte(core, 0xe030);
    return {
      playing,
      ship: null,
      // 0xff the soldier runs, less while he falls.
      drives: mine && step === 4 && byte(core, 0xe100) === 0xff,
      credits: (credits >> 4) * 10 + (credits & 0xf),
      ...(mine && step === 9 ? { naming: true } : {}),
    };
  },
};

/** "CONT", as the game writes it over the picture while it counts down. */
const CONT = [0x43, 0x4f, 0x4e, 0x54];

/**
 * Rygar (`tecmo/tecmo.cpp`, set `rygar`), found by reading the program and by playing it.
 * Two players take turns, and each of them plays with their own buttons.
 */
const RYGAR: TouchGameMap = {
  picture: { left: 0, right: 256, top: 0, bottom: 224 },
  reach: { left: 0, right: 256, top: 0, bottom: 224 },
  aspect: 4 / 3,
  second: "jump",
  turns: true,
  doubleTap: true,
  stick: 8,
  tapAttack: true,
  runAttack: 32,
  read(core, slot) {
    // Bit 0 a game or the demo runs, and 0x20 in the other one says that it is the demo.
    const running = (byte(core, 0xc029) & 1) !== 0 && (byte(core, 0xc02e) & 0x20) === 0;
    // The record of the player whose turn it is; bit 2 of its first byte: out of the game.
    const own = slot === 0 ? 0xc09e : 0xc18e;
    const mine = running && word(core, 0xc030) === own;
    const out = (byte(core, own) & 4) !== 0;
    const offers = mine && !out && bytes(core, 0xd14c, 4).every((char, i) => char === CONT[i]);
    // Bit 0 of the second byte: in the air. Bit 2 of the fourth: on the field.
    const body = bytes(core, slot === 0 ? 0xc0ce : 0xc1be, 4);
    return {
      playing: running && !offers,
      ship: null,
      drives: mine && !out && !offers && (body[3]! & 4) !== 0,
      credits: byte(core, 0xc03a),
      grounded: (body[1]! & 1) === 0,
      ...(offers ? { offers } : {}),
      // The end of the game, and then the name after a high score.
      ...(mine && out ? { naming: true } : {}),
    };
  },
};

/** Player 1's record in Guerrilla War, and how far player 2's is behind it. */
const GUERRILLA = 0xe3bc;
const GUERRILLA_SIZE = 0x64;

/**
 * Guerrilla War (`snk/snk.cpp`, set `gwar`), found by reading the program and by playing it.
 * A player can join, and go on, with their own Start. The title and the countdown to continue
 * are the same step, where player 1's Start is for one and player 2's for both.
 */
const GUERRILLA_WAR: TouchGameMap = {
  // It has 400 lines, but the finger needs pixels as high as they are wide.
  picture: { left: 0, right: 224, top: 0, bottom: 299 },
  reach: { left: 0, right: 224, top: 0, bottom: 299 },
  second: "grenadeTank",
  pair: true,
  coinPays: [1, 2],
  doubleTap: true,
  stick: 8,
  aims: true,
  read(core, slot) {
    const record = GUERRILLA + slot * GUERRILLA_SIZE;
    // Bit 3: a paid game; the demo has bit 1. Both, or bit 4, is a memory test.
    const paid = (byte(core, 0xe3ad) & 0x1a) === 8;
    // 0 on foot, 1 in a tank, 0xff not in the game.
    const place = byte(core, record + 1);
    const joined = paid && place !== 0xff;
    // With this one. A player without any is writing a name, or about to leave.
    const lives = byte(core, record + 0x30);
    const playing = joined && lives !== 0;
    // Two decimal digits.
    const credits = byte(core, 0xe3aa);
    return {
      playing,
      ship: null,
      drives: playing,
      credits: (credits >> 4) * 10 + (credits & 0xf),
      // The dial has 12 clicks, but each one turns him by an eighth, on foot and in a tank.
      aim: (byte(core, record + 0x17) >> 1) & 7,
      ...(place === 1 ? { holdFire: true } : {}),
      ...(joined && lives === 0 ? { naming: true } : {}),
    };
  },
};

/** Games that can be played by touch, by MAME driver. */
export const TOUCH_GAMES: Readonly<Record<string, TouchGameMap>> = {
  raiden: RAIDEN,
  raiden2: RAIDEN2,
  twincobr: TWIN_COBRA,
  jackal: JACKAL,
  geminij: GEMINI_WING,
  tigerh: TIGER_HELI,
  gridlee: GRIDLEE,
  twinbee: TWINBEE,
  tankfrce: TANK_FORCE,
  commando: COMMANDO,
  rygar: RYGAR,
  gwar: GUERRILLA_WAR,
};
