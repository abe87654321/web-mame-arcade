import { CoreCapabilityError } from "../core/errors";
import type { Core } from "../core/types";
import { BUTTON_BITS } from "../input/buttons";
import type { TouchControls } from "../input/touch";
import type { Pacer } from "../netplay/pacer";
import { createEnemyHold, type HoldCore } from "./enemy-hold";
import type { TouchGameMap, TouchGameState } from "./touch-maps";

/**
 * Plays a game with touch controls, alone or online (T76). The core runs one
 * frame at a time, so each frame can be given the buttons that take the ship
 * towards the finger. Where the ship is comes from the game's memory.
 */

/** "continuing": a game was lost, and the next one starts by itself. */
export type TouchPhase = "ready" | "continuing" | "starting" | "playing";

/** Frames a button is held for the game to notice it. */
const PRESS = 4;
/** Between two coins, and between two presses of Start. */
const PRESS_EVERY = 30;
const GIVE_UP = 1200;
/** Let a lost game be seen before it continues by itself. */
const AFTER_GAME = 90;
/** What the game says is true when it has said it for this many frames. */
const STEADY = 8;
/**
 * A game that starts up tests its memory with patterns, which look like credits.
 * It takes coins only after its credits stood still this long.
 */
const SETTLED = 60;
/** Patterns that stay for a while are far more than anybody pays at once. */
const MOST_COINS = 4;
/** More frames than a match ever goes back. */
const KEEP_SENT = 60;

/** What the player's Config menu can do, alone and online. */
export interface TouchMenu {
  /** Insert a coin; one inserted while the game is held still goes in after. */
  coin(): void;
  /** Press Start until the game runs. Needs a coin first. */
  start(): void;
}

export interface TouchGame extends TouchMenu {
  /** Run the frames that are due; `buttons` come from a keyboard or gamepad. */
  tick(buttons: number): void;
  /** Hold a running game still, e.g. while the menu is open. */
  pause(on: boolean): void;
}

interface PlayerDeps {
  controls: TouchControls;
  now: () => number;
  /** The phase or the number of credits changed; `missing` coins are needed to start. */
  onChange: (phase: TouchPhase, credits: number, missing: number) => void;
  /** Pay for and start the next game when one is lost. */
  autoContinue: () => boolean;
}

/** Turns the fingers and the menu into one player's buttons, frame by frame. */
function createTouchPlayer(deps: PlayerDeps & { cost?: () => number }) {
  const { controls } = deps;
  let phase: TouchPhase = "ready";
  /** Frames since the phase began. */
  let age = 0;
  /** A game was just lost, so the next one may continue it. */
  let lost = false;
  let bombFrames = 0;
  /** Frames the player had, with those that the enemies missed. */
  let rhythm = 0;
  /** In the game, and still to be inserted. */
  let credits = 0;
  let coins = 0;
  /** The coin going in now, in frames, and whether the game has counted it. */
  let coin: { age: number; counted: boolean } | null = null;

  /** Coins that a game still needs. */
  const missing = (): number => Math.max(0, (deps.cost?.() ?? 1) - credits - coins);
  /** Frames that the game has said something new. */
  let newCredits = { value: 0, age: 0 };
  let newPlaying = 0;
  let settled = false;

  const report = (): void => {
    const shown = phase === "ready" && lost && deps.autoContinue() ? "continuing" : phase;
    deps.onChange(shown, credits + coins, missing());
  };

  const enter = (next: TouchPhase): void => {
    phase = next;
    age = 0;
    report();
  };

  /** The coin button for this frame. */
  const insertCoins = (): number => {
    // One that did not count, because the game was still loading, goes again.
    if (coin && coin.age >= PRESS_EVERY) coin = null;
    if (!coin && coins > 0 && settled) coin = { age: 0, counted: false };
    if (!coin) return 0;
    coin.age += 1;
    return coin.age <= PRESS ? BUTTON_BITS.coin : 0;
  };

  return {
    phase: () => phase,
    /** Notice what the game did, and steer. */
    steer(state: TouchGameState): number {
      if (state.credits !== newCredits.value) newCredits = { value: state.credits, age: 0 };
      newCredits.age += 1;
      const first = !settled;
      settled ||= newCredits.age >= SETTLED;
      const believed =
        newCredits.age >= SETTLED ||
        (newCredits.age >= STEADY && state.credits <= credits + MOST_COINS);
      if (settled && believed && state.credits !== credits) {
        if (!first && coin && !coin.counted && state.credits > credits) {
          coin.counted = true;
          coins -= 1;
        }
        credits = state.credits;
        report();
      }
      newPlaying = state.playing === (phase === "playing") ? 0 : newPlaying + 1;
      if (newPlaying >= STEADY) {
        newPlaying = 0;
        lost = !state.playing;
        enter(state.playing ? "playing" : "ready");
      }
      if (phase === "ready" && lost && age === AFTER_GAME && deps.autoContinue()) {
        coins += missing();
        enter("starting");
      }
      rhythm += 1;
      const mask = controls.steer(state.ship, deps.now(), state.ground);
      if (controls.takeBomb() && state.ship) bombFrames = PRESS;
      return mask;
    },
    /** The other buttons, for a frame that counts for the whole game. */
    press(state: TouchGameState): number {
      let mask = insertCoins();
      if (phase === "starting") {
        if (coins === 0 && !coin && age % PRESS_EVERY >= PRESS_EVERY - PRESS) {
          mask |= BUTTON_BITS.start;
        }
        if (age >= GIVE_UP) {
          lost = false;
          enter("ready");
        }
      } else if (state.ship) {
        // These games fire once per press, so automatic fire is quick tapping.
        if (rhythm % 4 < 2) mask |= BUTTON_BITS.b1;
        if (bombFrames > 0) mask |= BUTTON_BITS.b2;
      }
      if (bombFrames > 0) bombFrames -= 1;
      age += 1;
      return mask;
    },
    coin(): void {
      coins += 1;
      report();
    },
    start(): void {
      if (phase === "ready" && missing() === 0) enter("starting");
    },
  };
}

/** The game's state for player `slot`, or null while MAME is still loading it. */
function look(
  map: TouchGameMap,
  core: Pick<Core, "readMemory">,
  slot: number,
): TouchGameState | null {
  try {
    return map.read(core, slot);
  } catch (error) {
    if (error instanceof CoreCapabilityError) throw error;
    return null;
  }
}

/** One player alone: this steps the core itself. */
export function createTouchGame(
  deps: PlayerDeps & {
    core: HoldCore;
    map: TouchGameMap;
    pacer: Pacer;
    /** How fast everything but the player goes, 1 for the arcade machine's speed. */
    enemySpeed: () => number;
    /** The buttons the game was given. */
    onButtons?: (mask: number) => void;
  },
): TouchGame {
  const { core, map, pacer } = deps;
  const player = createTouchPlayer(deps);
  const runPlayerOnly = map.player && createEnemyHold(core, map.player);
  let frame = 0;
  let paused = false;
  /** The part of a frame that the enemies are owed. */
  let enemies = 0;

  const run = (buttons: number): void => {
    const state = look(map, core, 0);
    if (!state) return;
    let mask = buttons | player.steer(state);
    if (runPlayerOnly && player.phase() === "playing") {
      enemies += deps.enemySpeed();
      // The margin is for sums like 0.1 + 0.2.
      if (enemies < 0.999) {
        runPlayerOnly(frame, mask);
        return;
      }
      enemies = Math.max(0, enemies - 1);
    }
    mask |= player.press(state);
    core.step(frame, [mask, 0, 0, 0]);
    deps.onButtons?.(mask);
    frame += 1;
  };

  return {
    tick(buttons) {
      if (paused && player.phase() === "playing") {
        pacer.reset();
        return;
      }
      const due = pacer.due();
      for (let i = 0; i < due; i += 1) run(buttons);
      pacer.consume(due);
    },
    coin: player.coin,
    start: player.start,
    pause(on) {
      paused = on;
    },
  };
}

export interface TouchMatchPlayer extends TouchMenu {
  /** This player's buttons for `frame`, which the match is about to send. */
  buttons(frame: number, held: number): number;
}

/**
 * One player of an online match. The match steps the core, and it sends buttons
 * a few frames before they count. So the ship is steered from where the buttons
 * already sent will take it; otherwise it would fly past the finger and back.
 * Reading the memory changes nothing, so the players' games stay the same.
 */
export function createTouchMatchPlayer(
  deps: PlayerDeps & {
    core: Pick<Core, "readMemory">;
    map: TouchGameMap;
    /** This player's seat, from 0. */
    slot: () => number;
    /** The next frame the core will run. */
    nextFrame: () => number;
  },
): TouchMatchPlayer {
  const { core, map } = deps;
  const shipStep = map.step ?? 2;
  // When players take turns, player 1's Start is for one player only and player
  // 2's is for both. So only player 2 can start the next game for both.
  const forBoth = (): boolean => map.turns === true && deps.slot() > 0;
  const player = createTouchPlayer({
    ...deps,
    cost: () => (forBoth() ? 2 : 1),
    autoContinue: () => (!map.turns || forBoth()) && deps.autoContinue(),
  });
  /** Buttons sent for frames that the core may not have run yet. */
  const sent = new Map<number, number>();

  return {
    buttons(frame, held) {
      const state = look(map, core, deps.slot());
      if (!state) return held;
      const next = deps.nextFrame();
      let ship = state.ship;
      for (const [at, mask] of sent) {
        // A correction can go back a few frames, so keep some that have run.
        if (at < next - KEEP_SENT || at >= frame) {
          sent.delete(at);
          continue;
        }
        if (at < next || !ship) continue;
        const way = (more: number, less: number): number =>
          (mask & more ? shipStep : 0) - (mask & less ? shipStep : 0);
        ship = {
          x: ship.x + way(BUTTON_BITS.right, BUTTON_BITS.left),
          y: ship.y + way(BUTTON_BITS.down, BUTTON_BITS.up),
        };
      }
      const mask = held | player.steer({ ...state, ship }) | player.press(state);
      sent.set(frame, mask);
      return mask;
    },
    coin: player.coin,
    start: player.start,
  };
}
