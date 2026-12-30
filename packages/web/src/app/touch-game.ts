import { CoreCapabilityError } from "../core/errors";
import type { Core } from "../core/types";
import { BUTTON_BITS } from "../input/buttons";
import {
  createTouchControls,
  type Point,
  type TouchControls,
  type TouchSettings,
} from "../input/touch";
import { createDial } from "../input/dial";
import { createActionControls } from "../input/touch-actions";
import type { Pacer } from "../netplay/pacer";
import { createEnemyHold, type HoldCore } from "./enemy-hold";
import type { TouchGameMap, TouchGameState } from "./touch-maps";

/**
 * Plays a game with touch controls, alone or online (T76). The core runs one
 * frame at a time, so each frame can be given the buttons that take the ship
 * towards the finger. Where the ship is comes from the game's memory.
 */

/**
 * "continuing": a game was lost, and the next one starts by itself. "asked": Start
 * takes one of the partner's lives.
 */
export type TouchPhase = "ready" | "continuing" | "starting" | "playing" | "asked";

/** The controls of this game: what its fingers do. */
export const createGameControls = (
  map: TouchGameMap,
  settings: () => TouchSettings,
): TouchControls =>
  map.doubleTap ? createActionControls({ ...map, settings }) : createTouchControls({ ...map, settings });

/** Frames a button is held for the game to notice it. */
const PRESS = 4;
/** Between two coins, and between two presses of Start. */
const PRESS_EVERY = 30;
const GIVE_UP = 1200;
/** TwinBee warms up for 45 seconds before it takes a coin. */
const GIVE_UP_COIN = 5400;
/** Let a lost game be seen before it continues by itself. */
const AFTER_GAME = 90;
/** What the game says is true when it has said it for this many frames. */
const STEADY = 8;
/**
 * A game that starts up tests its memory with patterns, which look like credits.
 * It takes coins only after its credits stood still this long.
 */
const SETTLED = 60;
/** No game counts more credits. Guerrilla War's test leaves 165 for longer than `SETTLED`. */
const FULL = 99;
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
  /**
   * The phase, the number of credits or automatic fire changed; `missing` coins are
   * needed to start. `firing` only in a game where it can be off.
   */
  onChange: (phase: TouchPhase, credits: number, missing: number, firing?: boolean) => void;
  /** Pay for and start the next game when one is lost. */
  autoContinue: () => boolean;
}

/** Turns the fingers and the menu into one player's buttons, frame by frame. */
function createTouchPlayer(
  deps: PlayerDeps & {
    map: TouchGameMap;
    /** Credits that a game takes. */
    cost?: () => number;
    /** Credits for one coin. */
    pays?: () => number;
  },
) {
  const { controls, map } = deps;
  /** There is something to steer, and it fires. */
  const acts = (state: TouchGameState): boolean => canAct(map, state);
  const pays = (): number => deps.pays?.() ?? 1;
  let phase: TouchPhase = "ready";
  /** Frames since the phase began. */
  let age = 0;
  /** A game was just lost, so the next one may continue it. */
  let lost = false;
  let bombFrames = 0;
  /** The game offers one of the partner's lives, and the frames to press Start for it. */
  let asks = false;
  let takeFrames = 0;
  let firing = controls.firing?.();
  /** With `tapAttack`: frames left of the attack that a tap made. */
  let attackFrames = 0;
  /** The stick points to a side. */
  let runs = false;
  /** Frames since the last automatic attack began, in a game with `runAttack`. */
  let sinceAttack = 0;
  /** Frames the player had, with those that the enemies missed. */
  let rhythm = 0;
  /** In the game, and still to be inserted. */
  let credits = 0;
  let coins = 0;
  /** The coin going in now, in frames, and whether the game has counted it. */
  let coin: { age: number; counted: boolean } | null = null;

  /** Coins that a game still needs. */
  const missing = (): number =>
    Math.max(0, Math.ceil(((deps.cost?.() ?? 1) - credits) / pays()) - coins);
  /** Frames that the game has said something new. */
  let newCredits = { value: 0, age: 0 };
  let newPlaying = 0;
  let settled = false;
  /** Coins that the menu was last told are missing. */
  let toldMissing = 0;

  const report = (): void => {
    const shown =
      phase === "ready" && lost && deps.autoContinue()
        ? "continuing"
        : phase === "playing" && asks
          ? "asked"
          : phase;
    toldMissing = missing();
    deps.onChange(shown, credits + coins * pays(), toldMissing, firing);
  };

  const enter = (next: TouchPhase): void => {
    phase = next;
    age = 0;
    report();
  };

  /** Automatic fire presses button 1 in this frame. */
  const taps = (state: TouchGameState): boolean => {
    if (state.holdFire) return true;
    // These games fire once per press, so automatic fire is quick tapping.
    if (!map.runAttack) return rhythm % 4 < 2;
    sinceAttack += 1;
    if (sinceAttack >= (runs && state.grounded ? map.runAttack : 4)) sinceAttack = 0;
    return sinceAttack < 2;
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
      const real = state.credits <= FULL;
      settled ||= real && newCredits.age >= SETTLED;
      const believed =
        (real && newCredits.age >= SETTLED) ||
        (newCredits.age >= STEADY && state.credits <= credits + MOST_COINS);
      if (settled && believed && state.credits !== credits) {
        if (!first && coin && !coin.counted && state.credits > credits) {
          coin.counted = true;
          coins -= 1;
          if (phase === "starting") age = 0;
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
      // Player 1 began or lost a game that player 2 can join.
      if (missing() !== toldMissing) report();
      rhythm += 1;
      const mask = controls.steer(state.ship, deps.now(), state.ground, state.step);
      if (asks !== (state.asks === true) || firing !== controls.firing?.()) {
        asks = state.asks === true;
        firing = controls.firing?.();
        report();
      }
      // Tank Force has no second button to press by mistake.
      const bombs = map.second !== undefined || !map.stick;
      if (controls.takeBomb() && acts(state) && bombs) bombFrames = PRESS;
      if (controls.takeAttack?.() && acts(state)) attackFrames = PRESS;
      runs = (mask & (BUTTON_BITS.left | BUTTON_BITS.right)) !== 0;
      return map.stick && !acts(state) ? 0 : mask;
    },
    /** The other buttons, for a frame that counts for the whole game. */
    press(state: TouchGameState): number {
      let mask = insertCoins();
      if (state.naming) {
        // Nobody types with these controls, and it would wait for a minute.
        return mask | (rhythm % 4 < 2 ? BUTTON_BITS.b1 : 0);
      }
      if (takeFrames > 0) {
        takeFrames -= 1;
        if (asks) mask |= BUTTON_BITS.start;
      }
      if (phase === "starting") {
        if (coins === 0 && !coin && age % PRESS_EVERY >= PRESS_EVERY - PRESS) {
          mask |= BUTTON_BITS.start;
        }
        if (age >= (coins > 0 ? GIVE_UP_COIN : GIVE_UP)) {
          lost = false;
          enter("ready");
        }
      } else if (acts(state)) {
        if (firing !== false ? taps(state) : attackFrames > 0) mask |= BUTTON_BITS.b1;
        if (bombFrames > 0) mask |= BUTTON_BITS.b2;
      }
      if (bombFrames > 0) bombFrames -= 1;
      if (attackFrames > 0) attackFrames -= 1;
      age += 1;
      return mask;
    },
    coin(): void {
      coins += 1;
      report();
    },
    start(): void {
      if (asks) takeFrames = PRESS;
      else if (phase === "ready" && missing() === 0) enter("starting");
    },
  };
}

/** There is something for this player to steer (and to fire from). */
export function canAct(map: TouchGameMap, state: TouchGameState): boolean {
  return map.stick ? state.drives === true : state.ship !== null;
}

/** The game's state for player `slot`, or null while MAME is still loading it. */
export function look(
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

/** Where buttons that do not show in the game's memory yet will take the ship. */
function createForesight(map: TouchGameMap) {
  const { slowStick = false } = map;
  const masks = new Map<number, number>();
  return {
    sent: (frame: number, mask: number): void => void masks.set(frame, mask),
    /** `next` is the frame that the core runs next, `frame` the one to choose buttons for. */
    ship({ ship, step = map.step ?? 2 }: TouchGameState, next: number, frame: number): Point | null {
      for (const at of masks.keys()) {
        // A correction can go back a few frames, so keep some that have run.
        if (at < next - KEEP_SENT || at >= frame) masks.delete(at);
      }
      if (!ship) return null;
      let { x, y } = ship;
      for (let at = slowStick ? next - 1 : next; at < frame; at += 1) {
        const mask = (masks.get(at) ?? 0) & (slowStick ? (masks.get(at - 1) ?? 0) : ~0);
        const way = (more: number, less: number): number =>
          (mask & more ? step : 0) - (mask & less ? step : 0);
        x += way(BUTTON_BITS.right, BUTTON_BITS.left);
        y += way(BUTTON_BITS.down, BUTTON_BITS.up);
      }
      return { x, y };
    },
  };
}

/** Turns the gun of a game with `aims` to where the fingers point. */
function createAim(controls: TouchControls) {
  const dial = createDial();
  return {
    sent: dial.sent,
    /** The buttons for `frame`; `next` is the frame that the core runs next. */
    turn({ aim, drives }: TouchGameState, next: number, frame: number): number {
      if (aim !== undefined && drives) return dial.turn(aim, controls.aim?.() ?? null, next, frame);
      dial.forget();
      return 0;
    },
  };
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
  /** Player-only frames leave `frame` as it is, so the ship's steps have their own count. */
  let steps = 0;
  const foresight = createForesight(map);
  const aim = createAim(deps.controls);
  /** The part of a frame that the enemies are owed. */
  let enemies = 0;

  const run = (buttons: number): void => {
    const state = look(map, core, 0);
    if (!state) return;
    const ship = foresight.ship(state, steps, steps);
    let mask = buttons | player.steer({ ...state, ship }) | aim.turn(state, steps, steps);
    foresight.sent(steps, mask);
    aim.sent(steps, mask);
    steps += 1;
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
  // In such a game player 1's Start is for one player only and player 2's is for
  // both. So only player 2 can start the next game for both.
  const forBoth = (): boolean => map.turns === true && deps.slot() > 0;
  /** Player 2 can only join player 1's game, or pays for both. */
  const paysForTwo = (): boolean =>
    forBoth() || (map.pair === true && deps.slot() > 0 && look(map, core, 0)?.playing !== true);
  /** The game waits for this player alone, who goes on with one coin and the own Start. */
  let offered = false;
  const player = createTouchPlayer({
    ...deps,
    pays: () => map.coinPays?.[deps.slot()] ?? 1,
    cost: () => (!offered && paysForTwo() ? 2 : 1),
    autoContinue: () => (offered || !map.turns || forBoth()) && deps.autoContinue(),
  });
  const foresight = createForesight(map);
  const aim = createAim(deps.controls);

  return {
    buttons(frame, held) {
      const state = look(map, core, deps.slot());
      if (!state) return held;
      offered = state.offers === true;
      const next = deps.nextFrame();
      const ship = foresight.ship(state, next, frame);
      const steered = player.steer({ ...state, ship }) | aim.turn(state, next, frame);
      const mask = held | steered | player.press(state);
      foresight.sent(frame, mask);
      aim.sent(frame, mask);
      return mask;
    },
    coin: player.coin,
    start: player.start,
  };
}
