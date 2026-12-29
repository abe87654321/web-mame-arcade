/**
 * Viewer playback buffer (T31, T65). Pure and clock-injected: it turns the decoded
 * input stream into the exact `FrameInputs` a viewer's frozen core must step,
 * staying a few frames behind live so network jitter rarely stops the picture.
 *
 * What counts is the reserve: the inputs still in hand right after a step. If it never
 * got below one frame for 1.5 seconds, the rest of it was only delay, and is caught up
 * at once. If it ran out, the playback slows a little until there is one again. So the
 * distance follows what the network needed just now, and the short waits the players
 * have for each other never add up to a delay (T80).
 *
 * A display that runs at about the game's rate gets one frame per refresh. Counting
 * milliseconds instead gave it none and then two several times a second (T79).
 *
 * Determinism: stepping is driven only by the inputs the relay recorded, and a
 * frame is emitted only when every required player's mask is present, so the
 * viewer's state matches the players' for the same frame. The injected `now`
 * affects *when* frames are stepped, never *what* is stepped — no `Date.now`,
 * no `Math.random`.
 */
import { decodeInput, type InputPacket } from "@wma/protocol";
import type { FrameInputs } from "../core/types";
import { createFrameTable, type FrameTable } from "./inputs";

export interface PlaybackDeps {
  /** Occupied player slots (the frame table's required set). */
  players: readonly number[];
  /** First frame to simulate; the boot frame, or a snapshot frame + 1. */
  startFrame: number;
  /** How far behind live to play while the inputs arrive in time, ms. */
  bufferMs: number;
  /** Emulated frame duration in milliseconds. */
  frameMs: number;
  /** Cap frames stepped per tick while catching up; default 8. */
  maxPerTick?: number;
}

export interface Playback {
  /** Stage one encoded input packet (from the relay's viewer stream). */
  onBytes(bytes: Uint8Array): void;
  /** `player` left the match: it holds no buttons from `frame` on (T57). */
  leave(player: number, frame: number): void;
  /** Frames due at wall-clock `now`, in order; usually 0 or 1 per tick. */
  tick(now: number): FrameInputs[];
  /** The next frame to step. */
  frame(): number;
  /** Newest frame every player's input is here for. */
  newest(): number;
  /** How often it ran out of inputs. */
  stops(): number;
  /** Resume after the core was loaded from a snapshot at `frame`. */
  seek(frame: number): void;
}

const DEFAULT_MAX_PER_TICK = 8;
/** The reserve is judged over this long, so hold-ups that come more often are absorbed. */
const WINDOW_MS = 1500;
/** Frames of reserve to keep. */
const RESERVE = 1;
/** More than this beyond the buffer (joining, a hidden tab) is caught up at once. */
const BURST_MS = 200;
/** Longest time between two ticks that is played back; longer means a hidden tab. */
const MAX_ELAPSED_MS = 500;
/** How far the display's rate may be off the game's to get one frame per refresh. */
const SAME_RATE = 0.03;
/** How much slower to play while there is no reserve. */
const SLOWDOWN = 0.05;

export function createPlayback(deps: PlaybackDeps): Playback {
  const { frameMs } = deps;
  const minFrames = Math.max(1, Math.ceil(deps.bufferMs / frameMs));
  const burstFrames = Math.ceil(BURST_MS / frameMs);
  const maxPerTick = deps.maxPerTick ?? DEFAULT_MAX_PER_TICK;
  const table: FrameTable = createFrameTable(deps.players);
  let playFrame = deps.startFrame;
  /** First frame some player's input is still missing for. */
  let readyEnd = deps.startFrame;
  /** Highest frame any packet covered; bounds the search for `readyEnd`. */
  let liveFrame = deps.startFrame - 1;
  let owed = 0;
  let stops = 0;
  /** Average time between ticks, to recognise the display's rate. */
  let tickMs = 0;
  let lastTick: number | null = null;
  /** Filling the buffer: at the start and after running dry. */
  let filling = true;
  let fillingSince: number | null = null;
  /** Smallest reserve in the current window, and in the last whole one. */
  let reserve = Infinity;
  let lastReserve = RESERVE;
  let windowStart = 0;
  /** Frames too many in reserve, still to be caught up. */
  let excess = 0;

  function restart(frame: number): void {
    playFrame = frame;
    readyEnd = frame;
    liveFrame = frame - 1;
    filling = true;
    fillingSince = null;
    excess = 0;
  }

  /** Frames the game played since the last tick. */
  function framesPassed(elapsed: number): number {
    const frames = elapsed / frameMs;
    // A single long tick says nothing about the display.
    if (frames > 0.5 && frames < 1.5) tickMs += (elapsed - tickMs) * (tickMs === 0 ? 1 : 0.05);
    const same = Math.abs(tickMs / frameMs - 1) < SAME_RATE;
    return same && frames > 0.5 ? Math.round(frames) : frames;
  }

  /** Whether the buffer may start to play. */
  function filled(now: number, buffered: number): boolean {
    if (buffered === 0) return false;
    fillingSince ??= now;
    // The time limit plays the last frames of a match that ended meanwhile.
    return buffered >= minFrames || now - fillingSince >= minFrames * frameMs;
  }

  /** Look at what was left after a step; see the top of this file. */
  function judge(now: number, left: number): void {
    reserve = Math.min(reserve, left);
    if (now - windowStart < WINDOW_MS) return;
    excess = Math.max(0, reserve - RESERVE);
    lastReserve = reserve;
    reserve = Infinity;
    windowStart = now;
  }

  return {
    onBytes(bytes: Uint8Array): void {
      let packet: InputPacket;
      try {
        packet = decodeInput(bytes);
      } catch {
        // A malformed or foreign packet must not stop playback.
        return;
      }
      if (packet.inputs.length === 0) return;
      packet.inputs.forEach((value, i) => {
        table.set(packet.player, packet.firstFrame + i, value);
      });
      const last = packet.firstFrame + packet.inputs.length - 1;
      if (last > liveFrame) liveFrame = last;
    },

    leave: (player, frame) => table.leave(player, frame),

    tick(now: number): FrameInputs[] {
      // After a hidden tab the burst below catches up, to the buffer and not past it.
      const elapsed =
        lastTick === null ? 0 : Math.max(0, Math.min(now - lastTick, MAX_ELAPSED_MS));
      lastTick = now;
      const passed = framesPassed(elapsed);
      while (readyEnd <= liveFrame && table.ready(readyEnd)) readyEnd += 1;
      const buffered = readyEnd - playFrame;

      if (filling) {
        if (!filled(now, buffered)) return [];
        filling = false;
        fillingSince = null;
        owed = 1;
        reserve = Infinity;
        lastReserve = RESERVE;
        windowStart = now;
      } else {
        owed += passed * (lastReserve < RESERVE ? 1 - SLOWDOWN : 1);
      }

      const behind = buffered - minFrames;
      if (behind > burstFrames) {
        owed = Math.max(owed, behind);
        excess = 0;
      } else if (excess > 0 && owed >= 1) {
        // One more per step: twice the speed for a moment.
        owed += 1;
        excess -= 1;
      }
      const due = Math.min(Math.floor(owed + 1e-6), buffered, maxPerTick);
      const stepped: FrameInputs[] = [];
      for (let i = 0; i < due; i++) {
        stepped.push(table.get(playFrame));
        playFrame += 1;
      }
      if (due > 0) table.prune(playFrame);
      owed -= due;
      if (owed >= 1 && playFrame === readyEnd) {
        // Ran dry: wait for a full buffer again instead of stuttering along.
        filling = true;
        fillingSince = null;
        excess = 0;
        owed = 0;
        stops += 1;
      } else if (due > 0) judge(now, readyEnd - playFrame);
      return stepped;
    },

    frame: () => playFrame,
    newest: () => readyEnd - 1,
    stops: () => stops,

    seek(frame: number): void {
      restart(frame + 1);
      table.clear(frame + 1);
    },
  };
}
