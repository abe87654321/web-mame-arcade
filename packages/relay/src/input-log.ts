/**
 * Per-match input log recorder (T30, docs/contracts/input-log.md). Opened on
 * `game.start`, appends decoded input packets (first write wins per
 * `(frame, slot)`, matching the T25 hash rule), and closes on `game.end` into
 * a dense `InputLog`. The stored artifact is gzip of the JSON bytes.
 */
import { gzipSync, gunzipSync } from "node:zlib";
import {
  INPUT_LOG_VERSION,
  MAX_FRAMES,
  PROTOCOL_VERSION,
  decodeInputLog,
  encodeInputLog,
  type InputLog,
  type InputLogDiagnostics,
  type InputLogGame,
  type InputPacket,
  type ViewerStats,
} from "@wma/protocol";

/** A seated player at match start (docs/contracts/input-log.md). */
export interface LogPlayer {
  slot: number;
  name: string;
}

export interface LogStart {
  frame: number;
  inputDelay: number;
  players: LogPlayer[];
}

export interface LogScore {
  slot: number;
  score: number;
}

type LogViewer = InputLogDiagnostics["viewers"][number];

/** Limits on what viewers add to a log: 16 viewers, the last half hour of each. */
const MAX_VIEWERS = 16;
const MAX_SAMPLES = 900;

export class InputLogRecorder {
  private readonly room: string;
  private readonly meta: InputLogGame;
  private readonly start: LogStart;
  private readonly masks = new Map<number, Map<number, number>>();
  /** Highest frame recorded per slot. */
  private readonly last = new Map<number, number>();
  /** Slots that left, with the first frame they no longer play (T57). */
  private readonly left = new Map<number, number>();
  /** Viewers by their number, for the log's diagnostics (T80). */
  private readonly viewers = new Map<number, LogViewer>();
  private readonly version: string;
  private closed = false;

  constructor(room: string, meta: InputLogGame, start: LogStart, version = "unknown") {
    this.room = room;
    this.meta = meta;
    this.start = start;
    this.version = version;
  }

  /**
   * Merge one decoded packet. Frames before `start.frame` are dropped, and a
   * repeated `(frame, slot)` keeps its first mask so a redundant overlapping
   * packet cannot change a frame already recorded. Returns whether anything new
   * was recorded.
   */
  append(packet: InputPacket): boolean {
    if (this.closed) return false;
    let recorded = false;
    packet.inputs.forEach((mask, offset) => {
      const frame = packet.firstFrame + offset;
      if (frame < this.start.frame) return;
      if (frame >= (this.left.get(packet.player) ?? Infinity)) return;
      let row = this.masks.get(frame);
      if (!row) {
        row = new Map();
        this.masks.set(frame, row);
      }
      if (row.has(packet.player)) return;
      row.set(packet.player, mask & 0xffff);
      if (frame > (this.last.get(packet.player) ?? -1)) this.last.set(packet.player, frame);
      recorded = true;
    });
    return recorded;
  }

  /**
   * `slot` left the match (T57). Returns the first frame it no longer plays:
   * one past its last recorded input, and never inside the neutral delay window.
   */
  leave(slot: number): number {
    const frame = Math.max(
      this.start.frame + this.start.inputDelay,
      (this.last.get(slot) ?? -1) + 1,
    );
    this.left.set(slot, frame);
    return frame;
  }

  /** Slots that left and the first frame each no longer plays (T57). */
  departed(): { slot: number; frame: number }[] {
    return [...this.left].map(([slot, frame]) => ({ slot, frame }));
  }

  /**
   * Highest frame recorded so far, or `start.frame - 1` when nothing has been
   * appended (T31). A joining viewer replays recorded inputs from the frame
   * after this snapshot.
   */
  lastFrame(): number {
    let last = this.start.frame - 1;
    for (const frame of this.masks.keys()) {
      if (frame > last) last = frame;
    }
    return last;
  }

  /** `viewer` watches this match (T80). */
  addViewer(viewer: number): void {
    if (this.viewers.has(viewer) || this.viewers.size >= MAX_VIEWERS) return;
    const joined = Math.max(this.start.frame, this.lastFrame());
    this.viewers.set(viewer, { viewer, version: null, joined, samples: [] });
  }

  /** Keep a viewer's report next to how far the match was when it came in (T80). */
  viewerStats(viewer: number, stats: ViewerStats): void {
    const entry = this.viewers.get(viewer);
    if (!entry) return;
    entry.version = stats.version;
    entry.samples.push({
      relay: Math.max(this.start.frame, this.lastFrame()),
      frame: stats.frame,
      newest: stats.newest,
      steps: stats.steps,
      refreshes: stats.refreshes,
      stops: stats.stops,
      longest: stats.longest,
      busy: stats.busy,
    });
    if (entry.samples.length > MAX_SAMPLES) entry.samples.shift();
  }

  /**
   * Re-encode the recorded inputs for frames `[fromFrame, lastFrame]` as wire
   * packets, one per player slot, chunked to `MAX_FRAMES` (T31 late-join
   * catch-up). Gaps read as neutral 0 and the input-delay window is forced
   * neutral, matching the closed log so a viewer steps the exact same frames.
   * A slot's packets end at its own last recorded frame: inputs that are only
   * late must never be sent as "no buttons", because receivers keep the first
   * value and would then play a different game (T57).
   */
  since(fromFrame: number): InputPacket[] {
    const first = Math.max(fromFrame, this.start.frame);
    const last = this.lastFrame();
    if (first > last) return [];
    const delayEnd = this.start.frame + this.start.inputDelay;
    const packets: InputPacket[] = [];
    for (const player of this.start.players) {
      const until = this.left.has(player.slot)
        ? last
        : Math.min(last, Math.max(this.last.get(player.slot) ?? -1, delayEnd - 1));
      for (let start = first; start <= until; start += MAX_FRAMES) {
        const end = Math.min(start + MAX_FRAMES - 1, until);
        const inputs: number[] = [];
        for (let frame = start; frame <= end; frame++) {
          const mask =
            frame < delayEnd ? 0 : (this.masks.get(frame)?.get(player.slot) ?? 0);
          inputs.push(mask & 0xffff);
        }
        packets.push({
          version: PROTOCOL_VERSION,
          player: player.slot,
          ackFrame: 0,
          firstFrame: start,
          inputs,
        });
      }
    }
    return packets;
  }

  /**
   * The seated players the log was opened for, in slot order (T32): used to
   * align the closed log's `end.scores` with its `start.players`.
   */
  startPlayers(): LogPlayer[] {
    return this.start.players.map((player) => ({ ...player }));
  }

  /** Close the log at `endFrame`; frames after it are dropped. */
  close(endFrame: number, scores: LogScore[], started: number, ended: number): InputLog {
    this.closed = true;
    const last = Math.max(endFrame, this.start.frame);
    const delayEnd = this.start.frame + this.start.inputDelay;
    const frames: number[][] = [];
    for (let frame = this.start.frame; frame <= last; frame++) {
      const row = this.masks.get(frame);
      // The first `inputDelay` frames are neutral by construction (docs/03);
      // force zeros so a stray packet cannot produce an invalid log.
      const neutral = frame < delayEnd;
      frames.push(
        this.start.players.map((player) =>
          neutral ? 0 : (row?.get(player.slot) ?? 0),
        ),
      );
    }
    return {
      v: INPUT_LOG_VERSION,
      room: this.room,
      meta: {
        driver: this.meta.driver,
        core_hash: this.meta.coreHash,
        mame_commit: this.meta.mameCommit,
        rom_hash: this.meta.romHash,
        dips: { ...this.meta.dips },
        mode: this.start.players.length === 1 ? "solo" : "coop",
      },
      start: {
        frame: this.start.frame,
        input_delay: this.start.inputDelay,
        players: this.start.players.map((player) => ({ ...player })),
        start_state_key: null,
      },
      end: { frame: last, scores },
      frames,
      diagnostics: {
        version: this.version,
        started: new Date(started).toISOString(),
        ended: new Date(ended).toISOString(),
        left: this.departed(),
        viewers: [...this.viewers.values()],
      },
    };
  }
}

/** Object-storage key for a closed log (docs/contracts/input-log.md). */
export function inputLogKey(room: string, logId: string): string {
  return `match/${room}/${logId}.json.gz`;
}

/** Encode a log into the stored artifact (gzip of its UTF-8 JSON). */
export function gzipInputLog(log: InputLog): Uint8Array {
  return new Uint8Array(gzipSync(encodeInputLog(log)));
}

/** Decode a stored artifact back into an `InputLog` (verifier/tests). */
export function gunzipInputLog(bytes: Uint8Array): InputLog {
  return decodeInputLog(new Uint8Array(gunzipSync(bytes)));
}
