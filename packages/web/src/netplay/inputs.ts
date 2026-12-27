/**
 * Input frame table and the redundant wire packet (T24). The lockstep loop
 * keeps every player's mask per frame here; a packet repeats the last
 * `MAX_FRAMES` (8) local frames so a single loss is not fatal
 * (docs/03-netplay-protocol.md, docs/contracts/input-packet.md).
 *
 * Pure and I/O-free: no clock, no sockets. `set` is first-wins because
 * redundancy makes duplicate frames normal, and a frame the clock already
 * stepped must never be rewritten.
 */
import {
  MAX_FRAMES,
  PROTOCOL_VERSION,
  decodeInput,
  encodeInput,
  type InputPacket,
} from "@wma/protocol";
import type { FrameInputs } from "../core/types";

const UNKNOWN = -1;

export interface FrameTable {
  /** True once every required player's inputs for `frame` are present. */
  ready(frame: number): boolean;
  /** Record a player's mask for a frame; first write wins. */
  set(player: number, frame: number, mask: number): boolean;
  /** True when `player`'s mask for `frame` is confirmed (not predicted). */
  has(player: number, frame: number): boolean;
  /**
   * `player`'s confirmed mask for `frame`, or undefined when absent. Unlike
   * `get`, this distinguishes "no input yet" from a real mask of 0 (T40).
   */
  at(player: number, frame: number): number | undefined;
  /**
   * The newest confirmed mask for `player` strictly before `frame`, or
   * undefined when none. Rollback predicts from this value (T40).
   */
  lastBefore(player: number, frame: number): number | undefined;
  /** Combined four-slot tuple for a frame; missing slots read as 0. */
  get(frame: number): FrameInputs;
  /** Highest frame seen from `player`, or -1. */
  ackOf(player: number): number;
  /**
   * `player` left the match (T57): from `frame` on it holds no buttons and is
   * never waited for. Frames that were already read are not affected.
   */
  leave(player: number, frame: number): void;
  /** The first frame `player` no longer plays, or undefined while it plays. */
  leftAt(player: number): number | undefined;
  /** Forget frames below `before` (already stepped) and refuse to refill them. */
  prune(before: number): void;
  /** Forget every staged frame and refuse refills below `floor` (resync). */
  clear(floor: number): void;
}

export function createFrameTable(slots: readonly number[]): FrameTable {
  const required = new Set(slots);
  const known = new Map<number, Int32Array>();
  const ack = new Map<number, number>();
  const left = new Map<number, number>();
  let floor = 0;

  /** `player`'s mask for `frame`, or UNKNOWN. */
  function read(player: number, frame: number): number {
    if (frame >= (left.get(player) ?? Infinity)) return 0;
    return known.get(frame)?.[player] ?? UNKNOWN;
  }

  return {
    ready(frame: number): boolean {
      return slots.every((slot) => read(slot, frame) !== UNKNOWN);
    },

    set(player: number, frame: number, mask: number): boolean {
      if (!required.has(player) || frame < floor) return false;
      const entry = known.get(frame) ?? new Int32Array(4).fill(UNKNOWN);
      if (entry[player] !== UNKNOWN) return false;
      entry[player] = mask & 0xffff;
      known.set(frame, entry);
      const current = ack.get(player) ?? -1;
      if (frame > current) ack.set(player, frame);
      return true;
    },

    has(player: number, frame: number): boolean {
      return required.has(player) && read(player, frame) !== UNKNOWN;
    },

    at(player: number, frame: number): number | undefined {
      if (!required.has(player)) return undefined;
      const value = read(player, frame);
      return value === UNKNOWN ? undefined : value;
    },

    lastBefore(player: number, frame: number): number | undefined {
      if (!required.has(player)) return undefined;
      let bestFrame = -1;
      let best: number | undefined;
      for (const [atFrame, entry] of known) {
        if (atFrame >= frame || atFrame <= bestFrame) continue;
        const value = entry[player];
        if (value === undefined || value === UNKNOWN) continue;
        bestFrame = atFrame;
        best = value;
      }
      return best;
    },

    get(frame: number): FrameInputs {
      const at = (slot: number): number => Math.max(0, read(slot, frame));
      return [at(0), at(1), at(2), at(3)];
    },

    ackOf: (player) => ack.get(player) ?? -1,

    leave(player: number, frame: number): void {
      left.set(player, frame);
    },

    leftAt: (player) => left.get(player),

    prune(before: number): void {
      for (const frame of known.keys()) {
        if (frame < before) known.delete(frame);
      }
      if (before > floor) floor = before;
    },

    clear(nextFloor: number): void {
      // Drop all staged input, including already-buffered future frames: after a
      // resync they belong to the pre-snapshot timeline and must not be stepped.
      known.clear();
      ack.clear();
      floor = nextFloor;
    },
  };
}

export interface BuildPacketOptions {
  player: number;
  /** Latest frame received from the receiver (docs/contracts/input-packet.md). */
  ackFrame: number;
  /** Masks per consecutive local frame, oldest first. */
  frames: readonly number[];
  /** Frame number of the last entry; `firstFrame` follows from the window. */
  endFrame: number;
}

/** Encode the last up-to-8 consecutive frames as a redundant input packet. */
export function buildInputPacket(options: BuildPacketOptions): Uint8Array {
  const { player, ackFrame, frames, endFrame } = options;
  if (frames.length === 0) {
    throw new RangeError("buildInputPacket requires at least one frame");
  }
  const count = Math.min(frames.length, MAX_FRAMES);
  const inputs = frames.slice(frames.length - count).map((m) => m & 0xffff);
  const packet: InputPacket = {
    version: PROTOCOL_VERSION,
    player,
    ackFrame,
    firstFrame: endFrame - count + 1,
    inputs,
  };
  return encodeInput(packet);
}

/**
 * Decode a packet and stage every frame it carries. Returns the packet.
 * `ignorePlayer` drops a peer trying to speak for our own slot (a spoof).
 */
export function applyPacket(
  table: FrameTable,
  bytes: Uint8Array,
  ignorePlayer?: number,
): InputPacket {
  const packet = decodeInput(bytes);
  if (packet.player !== ignorePlayer) {
    packet.inputs.forEach((value, i) => {
      table.set(packet.player, packet.firstFrame + i, value);
    });
  }
  return packet;
}
