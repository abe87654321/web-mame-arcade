import type { Core } from "../core/types";
import { BUTTON_BITS } from "../input/buttons";

/**
 * Slows the enemies of a game but not its player (T76). The game only knows
 * whole frames, in which everything moves. So on some frames it runs as usual
 * and is then put back to where it was, except for the player's ship and shots,
 * which keep the step they made. Everything else, the CPUs included, continues
 * from a complete saved state, so the game never sees half a frame.
 */

/** Which parts of a game's memory belong to the player. */
export interface PlayerMemory {
  /** Work RAM on `:maincpu`, from address 0. */
  ramSize: number;
  /** The sprite list, so that the picture shows every step. */
  sprites: { addr: number; size: number };
  /**
   * Copy what the player did from `after` to `held`. All three are work RAM;
   * `held` starts as a copy of `before`.
   */
  keep(before: Uint8Array, after: Uint8Array, held: Uint8Array): void;
}

export type HoldCore = Pick<Core, "step" | "save" | "load" | "readMemory" | "setMuted">;

const MOVES = BUTTON_BITS.up | BUTTON_BITS.down | BUTTON_BITS.left | BUTTON_BITS.right;

/** Every place in `state` that holds exactly `wanted`. */
function findAll(state: Uint8Array, wanted: Uint8Array): number[] {
  const found: number[] = [];
  for (let at = 0; at + wanted.length <= state.length; at += 1) {
    let i = 0;
    while (i < wanted.length && state[at + i] === wanted[i]) i += 1;
    if (i === wanted.length) found.push(at);
  }
  return found;
}

/**
 * Returns a function that runs frame `frame` for the player only, which leaves
 * `frame` as the next one to run. False when that is not possible, and then
 * nothing has happened.
 */
export function createEnemyHold(
  core: HoldCore,
  memory: PlayerMemory,
): (frame: number, buttons: number) => boolean {
  /** Where the memory is in a saved state; the same for as long as MAME runs. */
  let ramAt: number | null = null;
  let spritesAt: number[] = [];

  const locate = (state: Uint8Array): boolean => {
    if (ramAt !== null) return true;
    const read = (addr: number, size: number): Uint8Array =>
      core.readMemory!(":maincpu", "program", addr, size);
    const ram = findAll(state, read(0, memory.ramSize));
    if (ram.length !== 1) return false;
    ramAt = ram[0]!;
    // The list the game writes, and the copy that the next picture is drawn from.
    const sprites = read(memory.sprites.addr, memory.sprites.size);
    spritesAt = sprites.some((byte) => byte !== sprites[0]) ? findAll(state, sprites) : [];
    return true;
  };

  return (frame, buttons) => {
    const state = core.save();
    if (!locate(state) || ramAt === null) return false;
    // The sound of this frame comes when it runs for everyone.
    core.setMuted?.(true);
    // Shots and bombs that start now would be undone, so none do.
    core.step(frame, [buttons & MOVES, 0, 0, 0]);
    core.setMuted?.(false);
    const after = core.save();
    const end = ramAt + memory.ramSize;
    memory.keep(state.slice(ramAt, end), after.subarray(ramAt, end), state.subarray(ramAt, end));
    for (const at of spritesAt) state.set(after.subarray(at, at + memory.sprites.size), at);
    core.load(state, frame - 1);
    return true;
  };
}
