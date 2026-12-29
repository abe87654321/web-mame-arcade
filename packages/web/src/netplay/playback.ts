/**
 * Viewer playback buffer (T31, T65). Pure and clock-injected: it turns the decoded
 * input stream into the exact `FrameInputs` a viewer's frozen core must step,
 * staying a few frames behind live so network jitter rarely stops the picture.
 *
 * The distance starts at `bufferMs`. Each time the inputs come late it grows a
 * little, and it shrinks again while the connection behaves, so one hiccup does not
 * leave the viewer far behind (T79). Small differences are closed by playing slightly
 * faster or slower, large ones (joining from a snapshot, a hidden tab, a hiccup) in
 * bounded bursts.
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
  /** Resume after the core was loaded from a snapshot at `frame`. */
  seek(frame: number): void;
}

const DEFAULT_MAX_PER_TICK = 8;
/** Longest distance behind live that late inputs can lead to. */
const MAX_BUFFER_MS = 3000;
/** Inputs missing for longer than this mean a paused game, not a slow network. */
const PAUSE_MS = 1000;
/** Most the distance grows for one late input; it may have been a one-off. */
const MAX_GROWTH_MS = 50;
/** After this long without late inputs, give the extra distance back, */
const SHRINK_AFTER_MS = 5000;
/** one frame per this many ms. */
const SHRINK_EVERY_MS = 500;
/** Further behind than this (in ms, beyond the buffer) is caught up in bursts. */
const BURST_MS = 200;
/** Longest time between two ticks that is played back; longer means a hidden tab. */
const MAX_ELAPSED_MS = 500;
/** How far the display's rate may be off the game's to get one frame per refresh. */
const SAME_RATE = 0.03;
/** Most the playback speed is bent to close a small difference. */
const MAX_BEND = 0.1;
/** How long the measured distance is averaged over, so jitter does not bend the speed. */
const AVERAGE_MS = 500;

export function createPlayback(deps: PlaybackDeps): Playback {
  const { frameMs } = deps;
  const minFrames = Math.max(1, Math.ceil(deps.bufferMs / frameMs));
  const maxFrames = Math.max(minFrames, Math.ceil(MAX_BUFFER_MS / frameMs));
  const burstFrames = Math.ceil(BURST_MS / frameMs);
  const maxPerTick = deps.maxPerTick ?? DEFAULT_MAX_PER_TICK;
  const table: FrameTable = createFrameTable(deps.players);
  let playFrame = deps.startFrame;
  /** First frame some player's input is still missing for. */
  let readyEnd = deps.startFrame;
  /** Highest frame any packet covered; bounds the search for `readyEnd`. */
  let liveFrame = deps.startFrame - 1;
  let target = minFrames;
  let average = 0;
  let owed = 0;
  /** Average time between ticks, to recognise the display's rate. */
  let tickMs = 0;
  let lastTick: number | null = null;
  /** Filling the buffer: at the start and after running dry. */
  let filling = true;
  let fillingSince: number | null = null;
  let dryAt: number | null = null;
  let calmSince = 0;

  function restart(frame: number): void {
    playFrame = frame;
    readyEnd = frame;
    liveFrame = frame - 1;
    filling = true;
    fillingSince = null;
    dryAt = null;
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
    if (dryAt !== null) {
      const lateMs = now - dryAt;
      dryAt = null;
      if (lateMs < PAUSE_MS) {
        const growth = Math.ceil(Math.min(lateMs, MAX_GROWTH_MS) / frameMs);
        target = Math.min(maxFrames, target + growth);
      }
    }
    // The time limit plays the last frames of a match that ended meanwhile.
    return buffered >= target || now - fillingSince >= target * frameMs;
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
        average = Math.min(buffered, target);
        owed = 1;
        calmSince = now;
      } else {
        average += (buffered - average) * Math.min(1, elapsed / AVERAGE_MS);
        const off = average - target;
        const bend = Math.abs(off) < 1 ? 0 : off / target;
        owed += passed * (1 + Math.max(-MAX_BEND, Math.min(MAX_BEND, bend)));
      }
      if (target > minFrames && now - calmSince >= SHRINK_AFTER_MS) {
        target -= 1;
        calmSince = now - SHRINK_AFTER_MS + SHRINK_EVERY_MS;
      }

      const behind = buffered - target;
      if (behind > burstFrames) {
        owed = Math.max(owed, behind);
        average = target;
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
        dryAt = now;
        owed = 0;
      }
      return stepped;
    },

    frame: () => playFrame,

    seek(frame: number): void {
      restart(frame + 1);
      table.clear(frame + 1);
    },
  };
}
