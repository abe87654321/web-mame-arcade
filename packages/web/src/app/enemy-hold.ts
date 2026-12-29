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
  /** Work RAM on `:maincpu`. */
  ram: { addr: number; size: number };
  /** A saved state has the two bytes of each word the other way round (68000). */
  swapped?: boolean;
  /** The sprite list, so that the picture shows every step. */
  sprites: { addr: number; size: number };
  /**
   * Copy what the player did from `after` to `held`. All three are work RAM;
   * `held` starts as a copy of `before`. The first byte is the one at `ram.addr`.
   */
  keep(before: Uint8Array, after: Uint8Array, held: Uint8Array): void;
}

export type HoldCore = Pick<Core, "step" | "save" | "load" | "readMemory" | "setMuted">;

const MOVES = BUTTON_BITS.up | BUTTON_BITS.down | BUTTON_BITS.left | BUTTON_BITS.right;

/**
 * Every place in `state` that holds exactly `wanted`. It looks for the rarest byte
 * first, because comparing the long runs of zeros in both takes seconds on a phone.
 */
function findAll(state: Uint8Array, wanted: Uint8Array): number[] {
  const count = new Uint32Array(256);
  for (const byte of wanted) count[byte]! += 1;
  let rare = 0;
  for (let i = 1; i < wanted.length; i += 1) {
    if (count[wanted[i]!]! < count[wanted[rare]!]!) rare = i;
  }
  const found: number[] = [];
  const last = state.length - wanted.length;
  let hit = state.indexOf(wanted[rare]!, rare);
  while (hit !== -1 && hit - rare <= last) {
    const at = hit - rare;
    let i = 0;
    while (i < wanted.length && state[at + i] === wanted[i]) i += 1;
    if (i === wanted.length) found.push(at);
    hit = state.indexOf(wanted[rare]!, hit + 1);
  }
  return found;
}

/** The same bytes, each pair the other way round. */
function swapPairs(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length);
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    out[i] = bytes[i + 1]!;
    out[i + 1] = bytes[i]!;
  }
  return out;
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
  /** Between the order of the game's CPU and that of a saved state. */
  const turn = (bytes: Uint8Array): Uint8Array => (memory.swapped ? swapPairs(bytes) : bytes);

  const locate = (state: Uint8Array): boolean => {
    if (ramAt !== null) return true;
    const read = (addr: number, size: number): Uint8Array =>
      turn(core.readMemory!(":maincpu", "program", addr, size));
    const ram = findAll(state, read(memory.ram.addr, memory.ram.size));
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
    const end = ramAt + memory.ram.size;
    const before = turn(state.slice(ramAt, end));
    const held = before.slice();
    memory.keep(before, turn(after.subarray(ramAt, end)), held);
    state.set(turn(held), ramAt);
    for (const at of spritesAt) state.set(after.subarray(at, at + memory.sprites.size), at);
    core.load(state, frame - 1);
    return true;
  };
}
