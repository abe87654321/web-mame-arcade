/**
 * Rollback netplay loop (T40, docs/03-netplay-protocol.md). Unlike delay-based
 * lockstep, a missing remote input does not stall the match: the loop predicts
 * it from that player's last confirmed mask, steps ahead, and rewinds when the
 * real packet arrives.
 *
 * Invariants:
 * - Only `core.step(frame, inputs)` advances the machine. Prediction changes
 *   *when* a frame runs, never which inputs it ends up with.
 * - A frame can be corrected only while its predecessor's snapshot is still in
 *   the ring, so the loop never runs more than `window` frames ahead of the
 *   slowest confirmed peer. This keeps every late packet recoverable.
 * - Re-simulation is incremental: at most one already-shown frame per animation
 *   tick. A slow core therefore never exceeds the frame budget with a burst of
 *   rewinds; it briefly slows down until the correction is caught up.
 * - Hashes are reported only for frames that can no longer be corrected. The
 *   relay drops stale frames (`frame < hashFrame`), so a predicted hash for a
 *   still-correctable frame could trigger a false desync.
 * - The injected clock is used for the wait UX and the local over-load meter
 *   only; it never reaches the emulation path.
 */
import { MAX_FRAMES } from "@wma/protocol";
import type { Core, FrameInputs } from "../core/types";
import { applyPacket, buildInputPacket, createFrameTable } from "./inputs";
import type { LocalInput, LockstepStatus, NetplayLoop } from "./lockstep";
import { createPacer } from "./pacer";

export interface RollbackDeps {
  /** The loop owns the frame clock; snapshots make corrections possible. */
  core: Pick<Core, "step" | "save" | "load" | "setSilent" | "renderNow">;
  mySlot: number;
  players: readonly number[];
  /** Local input delay D in frames; the host announces it in `game.start`. */
  inputDelay: number;
  /** First frame to simulate; 0 for a fresh boot. */
  startFrame: number;
  /** Send one encoded packet to every peer and to the relay. */
  sendInput: (packet: Uint8Array) => void;
  /** Milliseconds clock for the wait timer only. */
  now: () => number;
  /** Status transitions ("waiting"/"running"); never called every tick. */
  onStatus?: (status: LockstepStatus) => void;
  /** CRC32 of the machine state at the frame just stepped. */
  hash?: () => number;
  /** Report a hash every this many frames; default 60. */
  hashInterval?: number;
  /** Receives `(frame, crc32)` once the frame can no longer be corrected. */
  onHash?: (frame: number, crc32: number) => void;
  /** Report "waiting" after this many ms without progress. */
  waitTimeoutMs?: number;
  /** Called once when the loop stalls (prediction budget exhausted). */
  onStall?: (frame: number) => void;
  /** Called when a stall persists past `stallEscalateMs`. */
  onStallEscalate?: (frame: number) => void;
  /** Escalate a still-stalled loop after this many ms; default 6000. */
  stallEscalateMs?: number;
  /**
   * Cap how far the local schedule may run ahead of the simulation. Defaults to
   * `inputDelay + 1` when paced: the lead *is* the felt input delay (T55).
   */
  maxLookahead?: number;
  /** Pace new frames to this many ms per frame using `now` (T55). */
  frameMs?: number;
  /**
   * One-way network delay to a peer in frames, or null when unknown. Lets the
   * peer that runs ahead ease off, instead of predicting (and re-simulating) a
   * full window for the whole match (T55).
   */
  peerLagFrames?: (slot: number) => number | null;
  /**
   * Correctable-frame window, 2..8; default 8. A smaller window costs less CPU
   * (fewer frames to re-simulate) but tolerates less jitter.
   */
  window?: number;
  /** Refuse to start when the ring would exceed this many bytes; default 64 MiB. */
  maxMemoryBytes?: number;
  /**
   * High-resolution clock for the local over-load meter. Defaults to `now`.
   * It only decides when to stop predicting; it never reaches `core.step`.
   */
  perfNow?: () => number;
  /** Called once when the loop degrades to wait-only for the rest of the match. */
  onDegrade?: (reason: RollbackDegradeReason) => void;
}

/** Why rollback gave up predicting (T40). */
export type RollbackDegradeReason = "slow" | "rollbacks";

export interface RollbackStats {
  /** Number of rewinds performed. */
  rollbacks: number;
  /** Number of slot/frame inputs that were predicted (including re-sims). */
  predictions: number;
  /** Set when the loop gave up predicting for the rest of the match (T40). */
  degraded: boolean;
  /** Exponentially weighted per-frame rollback cost in ms (local telemetry). */
  emaCostMs: number;
}

export interface RollbackLoop extends NetplayLoop {
  stats(): RollbackStats;
}

const DEFAULT_WAIT_TIMEOUT_MS = 2000;
const DEFAULT_MAX_LOOKAHEAD = 256;
/** New frames per tick at most, so catching up never becomes one long tick. */
const MAX_NEW_FRAMES_PER_TICK = 2;
/** Packets examined before deciding that we run ahead of a peer (T55). */
const SYNC_SAMPLES = 15;
/** Lead over the slowest peer, in frames, that is worth correcting (T55). */
const SYNC_AHEAD_FRAMES = 1.5;
const DEFAULT_HASH_INTERVAL = 60;
const DEFAULT_STALL_ESCALATE_MS = 6000;
const DEFAULT_WINDOW = 8;
const MIN_WINDOW = 2;
const MAX_WINDOW = 8;
const DEFAULT_MAX_MEMORY_BYTES = 64 * 1024 * 1024;
/** EMA per-tick rollback cost that triggers degradation. */
const DEGRADE_EMA_MS = 20;
/** Consecutive metered ticks above the threshold before degrading. */
const DEGRADE_EMA_TICKS = 60;
/** Frame span used for the rollback-storm detector. */
const DEGRADE_FRAME_WINDOW = 60;
/** Rewinds within one frame window that indicate a storm. */
const DEGRADE_ROLLBACKS = 20;
/** Ticks ignored before the over-load EMA starts (WASM/JIT warm-up). */
const DEGRADE_WARMUP_TICKS = 120;
/** Per-tick samples above this are one-off browser/JIT hitches, not load. */
const DEGRADE_MAX_SAMPLE_MS = 100;
/** How many already-sent local masks a resync keeps for the input log (T40). */
const OWN_HISTORY_FRAMES = 600;

interface Snapshot {
  /** Last stepped frame this state belongs to. */
  frame: number;
  state: Uint8Array;
}

export function createRollback(deps: RollbackDeps): RollbackLoop {
  const { core, mySlot, players, inputDelay, startFrame, sendInput, now } = deps;
  const waitTimeoutMs = deps.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  const hashInterval = deps.hashInterval ?? DEFAULT_HASH_INTERVAL;
  const stallEscalateMs = deps.stallEscalateMs ?? DEFAULT_STALL_ESCALATE_MS;
  const window = Math.min(
    MAX_WINDOW,
    Math.max(MIN_WINDOW, Math.floor(deps.window ?? DEFAULT_WINDOW)),
  );
  const { frameMs } = deps;
  const pacer =
    frameMs === undefined ? null : createPacer({ frameMs, now, maxDebt: window });
  // Unbounded growth here was seconds of permanent input lag: the schedule kept
  // running while the simulation waited or replayed (T55).
  const maxLookahead =
    deps.maxLookahead ?? (pacer ? inputDelay + 1 : DEFAULT_MAX_LOOKAHEAD);
  /** Per-peer lead samples since the last correction, and the newest frame seen. */
  const lead = new Map<number, { newest: number; samples: number; min: number }>();
  const maxMemoryBytes = deps.maxMemoryBytes ?? DEFAULT_MAX_MEMORY_BYTES;
  const perfNow = deps.perfNow ?? now;

  const table = createFrameTable(players);
  const history = new Map<number, FrameInputs>();
  const ring: Snapshot[] = [];
  // Newest frame with no gaps, per player. `lastBefore` may jump over a lost
  // frame; prediction must never outrun a gap or the late frame becomes
  // uncorrectable (desync under packet loss).
  const confirmedThrough = new Map<number, number>();
  const pendingHashes = new Map<number, number>();
  const dirty = new Set<number>();
  /** Masks for consecutive local frames ending at scheduleHead-1 (packet window). */
  const frames: number[] = [];
  // Local masks already sent, for replaying them after a resync (T40).
  const ownMasks = new Map<number, number>();

  let current = startFrame;
  let scheduleHead = startFrame + inputDelay;
  // The delay frames are neutral on every peer, so the first real input lands D
  // frames after the start without anyone inventing a mask.
  for (const player of players) confirmedThrough.set(player, startFrame - 1);
  for (let frame = startFrame; frame < scheduleHead; frame++) {
    table.set(mySlot, frame, 0);
    frames.push(0);
    ownMasks.set(frame, 0);
  }
  // Our neutral delay frames are confirmed (we authored them).
  confirmedThrough.set(mySlot, scheduleHead - 1);

  let boot: Uint8Array;
  try {
    boot = core.save();
  } catch (error) {
    throw new Error(`rollback unavailable: ${String(error)}`);
  }
  if (!boot || boot.length === 0) {
    throw new Error("rollback unavailable: the core has no save state");
  }
  if (boot.length * (window + 2) > maxMemoryBytes) {
    throw new Error(
      `rollback memory budget exceeded: ${boot.length} bytes × ${window + 2}`,
    );
  }
  ring.push({ frame: startFrame - 1, state: boot });

  let status: LockstepStatus = "running";
  let waitSince: number | null = null;
  let lastEscalateAt: number | null = null;
  let paused = false;
  /** Last frame to re-simulate after a rewind, or null when not catching up. */
  let catchUp: number | null = null;
  /** True while OSD presentation is suppressed across catch-up ticks. */
  let renderSuppressed = false;
  const stats: RollbackStats = {
    rollbacks: 0,
    predictions: 0,
    degraded: false,
    emaCostMs: 0,
  };
  let emaTicks = 0;
  let framesSinceCheck = 0;
  let rollbacksSinceCheck = 0;
  let rollbacksAtLastCheck = 0;

  function degrade(reason: RollbackDegradeReason): void {
    if (stats.degraded) return;
    stats.degraded = true;
    deps.onDegrade?.(reason);
  }

  /**
   * Update the local over-load meter. Prediction only changes *when* a frame
   * runs, never the inputs it ends up with, so this cannot affect determinism.
   */
  function meter(startedAt: number, stepped: number): void {
    emaTicks += 1;
    framesSinceCheck += stepped;
    // Ignore the warm-up: the first frames after boot compile WASM paths and
    // would otherwise poison the EMA into an immediate false degradation.
    if (emaTicks > DEGRADE_WARMUP_TICKS) {
      const cost = Math.min(
        DEGRADE_MAX_SAMPLE_MS,
        Math.max(0, perfNow() - startedAt),
      );
      const measured = emaTicks - DEGRADE_WARMUP_TICKS;
      stats.emaCostMs =
        measured === 1 ? cost : stats.emaCostMs * 0.95 + cost * 0.05;
    }
    rollbacksSinceCheck += stats.rollbacks - rollbacksAtLastCheck;
    rollbacksAtLastCheck = stats.rollbacks;
    if (
      !stats.degraded &&
      emaTicks >= DEGRADE_WARMUP_TICKS + DEGRADE_EMA_TICKS &&
      stats.emaCostMs > DEGRADE_EMA_MS
    ) {
      degrade("slow");
    }
    if (framesSinceCheck >= DEGRADE_FRAME_WINDOW) {
      if (!stats.degraded && rollbacksSinceCheck > DEGRADE_ROLLBACKS) {
        degrade("rollbacks");
      }
      framesSinceCheck = 0;
      rollbacksSinceCheck = 0;
    }
  }

  /** When degraded, wait for every real input instead of predicting. */
  function readyToStep(frame: number): boolean {
    return stats.degraded ? table.ready(frame) : canStep(frame);
  }

  function updateStatus(ready: boolean): void {
    if (ready) {
      if (waitSince === null) return;
      waitSince = null;
      lastEscalateAt = null;
      if (status === "waiting") {
        status = "running";
        deps.onStatus?.("running");
      }
      return;
    }
    if (waitSince === null) {
      waitSince = now();
      return;
    }
    if (status !== "waiting" && now() - waitSince >= waitTimeoutMs) {
      status = "waiting";
      deps.onStatus?.("waiting");
      deps.onStall?.(current);
      lastEscalateAt = now();
      return;
    }
    if (status === "waiting") {
      const at = now();
      if (lastEscalateAt === null) lastEscalateAt = at;
      if (at - lastEscalateAt >= stallEscalateMs) {
        lastEscalateAt = at;
        deps.onStallEscalate?.(current);
      }
    }
  }

  /** Extend `player`'s contiguous confirmed prefix after a new frame lands. */
  function advanceConfirmed(player: number): void {
    let frame = confirmedThrough.get(player) ?? startFrame - 1;
    const left = table.leftAt(player) ?? Infinity;
    while (frame + 1 < left && table.has(player, frame + 1)) frame += 1;
    // Everything after a departure is known: no buttons (T57).
    confirmedThrough.set(player, frame + 1 >= left ? Infinity : frame);
  }

  /** True when every input up to and including `frame` is confirmed. */
  function confirmedThroughFrame(frame: number): boolean {
    for (const player of players) {
      if ((confirmedThrough.get(player) ?? startFrame - 1) < frame) return false;
    }
    return true;
  }

  /**
   * True once every peer is confirmed or within the prediction window. The
   * bound uses the contiguous prefix, so a lost frame is corrected before the
   * loop can predict past the ring and make it unrecoverable.
   */
  function canStep(frame: number): boolean {
    for (const player of players) {
      if (table.has(player, frame)) continue;
      if (frame - (confirmedThrough.get(player) ?? startFrame - 1) > window) {
        return false;
      }
    }
    return true;
  }

  /** Inputs for `frame`: confirmed masks, otherwise last-confirmed prediction. */
  function resolve(frame: number): { inputs: FrameInputs; predicted: number } {
    const inputs: number[] = [];
    let predicted = 0;
    for (let slot = 0; slot < 4; slot++) {
      let value = 0;
      if (players.includes(slot)) {
        const confirmed = table.at(slot, frame);
        if (confirmed === undefined) {
          value = table.lastBefore(slot, frame) ?? 0;
          predicted += 1;
        } else {
          value = confirmed;
        }
      }
      inputs.push(value);
    }
    return {
      inputs: inputs as unknown as FrameInputs,
      predicted,
    };
  }

  function savePoint(frame: number): void {
    ring.push({ frame, state: core.save() });
    // Keep the point for `current - window - 1`: it is the earliest state a
    // still-correctable frame may need.
    const oldest = current - window - 1;
    while (ring.length > 0 && ring[0]!.frame < oldest) ring.shift();
  }

  function noteHash(frame: number): void {
    if (!deps.hash || !deps.onHash) return;
    if (frame <= 0 || frame % hashInterval !== 0) return;
    pendingHashes.set(frame, deps.hash());
  }

  function flushHashes(): void {
    if (!deps.onHash) return;
    const framesToSend = [...pendingHashes.keys()].sort((a, b) => a - b);
    for (const frame of framesToSend) {
      // Final once no snapshot for frame - 1 is retained and every input up to
      // the frame is confirmed (a gap may still be correctable).
      if (frame > current - window - 1) break;
      if (!confirmedThroughFrame(frame)) continue;
      deps.onHash(frame, pendingHashes.get(frame)!);
      pendingHashes.delete(frame);
    }
  }

  function stepFrame(frame: number): void {
    const { inputs, predicted } = resolve(frame);
    core.step(frame, inputs);
    history.set(frame, inputs);
    stats.predictions += predicted;
    current = frame + 1;
    savePoint(frame);
    noteHash(frame);
  }

  /** Find the earliest dirty frame whose re-simulated inputs would change. */
  function earliestMismatch(): number | null {
    let earliest: number | null = null;
    for (const frame of dirty) {
      if (frame > current - 1) continue;
      const used = history.get(frame);
      if (!used) continue;
      for (const player of players) {
        const actual = table.at(player, frame);
        if (actual !== undefined && actual !== used[player]) {
          if (earliest === null || frame < earliest) earliest = frame;
          break;
        }
      }
    }
    return earliest;
  }

  function suppressRender(on: boolean): void {
    if (on === renderSuppressed) return;
    renderSuppressed = on;
    core.setSilent?.(on);
    if (!on) core.renderNow?.();
  }

  /** Rewind to `frame - 1`; the replay continues one frame per tick. */
  function rewindTo(frame: number): void {
    const target = frame - 1;
    const point = ring.find((snapshot) => snapshot.frame === target);
    if (!point) return;
    // If a correction is already in flight, its target is the last frame the
    // original (pre-correction) timeline reached.
    const lastStepped = catchUp !== null ? Math.max(catchUp, current - 1) : current - 1;
    // Frames the player already saw are re-simulated (their draw still runs,
    // because screen state is saved/hashed) but not presented again. The
    // corrected current frame is presented once catch-up finishes (T40).
    suppressRender(true);
    core.load(point.state, point.frame);
    current = frame;
    catchUp = lastStepped;
    // Drop snapshots and hashes from the abandoned timeline; the incremental
    // replay rebuilds them from `frame` on.
    while (ring.length > 0 && ring[ring.length - 1]!.frame >= target) ring.pop();
    ring.push(point);
    for (const pending of [...pendingHashes.keys()]) {
      if (pending >= frame) pendingHashes.delete(pending);
    }
    stats.rollbacks += 1;
  }

  /** The first frame that was never shown; a replay does not move it back. */
  function frontier(): number {
    return catchUp === null ? current : Math.max(current, catchUp + 1);
  }

  /**
   * Estimate how far we run ahead of `player` from a fresh packet. A peer sends
   * just before it steps, with `inputDelay` frames scheduled beyond that step.
   */
  function sampleLead(player: number, endFrame: number): void {
    const lag = deps.peerLagFrames?.(player) ?? null;
    if (lag === null) return;
    const entry = lead.get(player) ?? {
      newest: -1,
      samples: 0,
      min: Number.POSITIVE_INFINITY,
    };
    lead.set(player, entry);
    if (endFrame <= entry.newest) return;
    entry.newest = endFrame;
    entry.samples += 1;
    // Count owed frames too: a replay holds us back only for a few ticks.
    const position = frontier() + (pacer?.backlog() ?? 0);
    // The minimum ignores jitter: a late packet only makes us look further ahead.
    entry.min = Math.min(entry.min, position - (endFrame - inputDelay + 1) - lag);
  }

  /** Give up one frame when every recent packet says we run ahead of a peer. */
  function easeOff(): boolean {
    let ahead = false;
    for (const entry of lead.values()) {
      if (entry.samples < SYNC_SAMPLES) continue;
      if (entry.min > SYNC_AHEAD_FRAMES) ahead = true;
      entry.samples = 0;
      entry.min = Number.POSITIVE_INFINITY;
    }
    return ahead;
  }

  /** Schedule this browser's mask for the next unscheduled frame. */
  function scheduleLocal(localMask: LocalInput): void {
    const raw = typeof localMask === "function" ? localMask(scheduleHead) : localMask;
    const mask = raw & 0xffff;
    if (table.set(mySlot, scheduleHead, mask)) {
      frames.push(mask);
      ownMasks.set(scheduleHead, mask);
      advanceConfirmed(mySlot);
    }
    scheduleHead += 1;
    if (scheduleHead % OWN_HISTORY_FRAMES === 0) {
      const floor = scheduleHead - OWN_HISTORY_FRAMES;
      for (const own of ownMasks.keys()) {
        if (own < floor) ownMasks.delete(own);
      }
    }
  }

  function reconcile(): void {
    if (dirty.size === 0) return;
    const earliest = earliestMismatch();
    if (earliest !== null) rewindTo(earliest);
    // Frames whose confirmed value already matches (or that are now in the
    // past and were covered by the replay) carry no further work.
    dirty.clear();
  }

  return {
    tick(localMask: LocalInput): void {
      if (paused) return;
      const startedAt = perfNow();
      const frameBefore = current;
      reconcile();
      const due = pacer ? pacer.due() : Number.POSITIVE_INFINITY;
      // A display faster than the game: only a pending replay may use this
      // callback (T55).
      if (due === 0 && catchUp === null) return;
      // Paced ticks keep the lead at exactly `maxLookahead` beyond the newest
      // shown frame; unpaced ticks schedule exactly one frame.
      do {
        const from = pacer ? frontier() : current;
        if (scheduleHead - from >= maxLookahead) break;
        scheduleLocal(localMask);
      } while (pacer);
      if (frames.length > 0) {
        sendInput(
          buildInputPacket({
            player: mySlot,
            // Informational: rollback needs actual frames, not a per-peer ack.
            ackFrame: Math.max(0, current - 1),
            frames,
            endFrame: scheduleHead - 1,
          }),
        );
        if (frames.length > MAX_FRAMES) {
          frames.splice(0, frames.length - MAX_FRAMES);
        }
      }

      if (catchUp !== null) {
        // Re-simulate exactly one already-shown frame, then yield to the next
        // animation tick. This keeps a slow core under its frame budget.
        stepFrame(current);
        if (current > catchUp) {
          catchUp = null;
          suppressRender(false);
        }
        flushHashes();
        meter(startedAt, current - frameBefore);
        updateStatus(true);
        return;
      }

      if (pacer && easeOff()) {
        pacer.consume(1);
        updateStatus(true);
        return;
      }
      const budget = pacer ? Math.min(due, MAX_NEW_FRAMES_PER_TICK) : due;
      let stepped = 0;
      while (
        stepped < budget &&
        current < scheduleHead &&
        readyToStep(current)
      ) {
        // A slow machine must not double its work per tick to chase the clock.
        if (
          frameMs !== undefined &&
          stepped > 0 &&
          perfNow() - startedAt > frameMs / 2
        ) {
          break;
        }
        stepFrame(current);
        stepped += 1;
      }
      pacer?.consume(stepped);
      flushHashes();
      meter(startedAt, current - frameBefore);
      const stalled = current < scheduleHead && !readyToStep(current);
      if (stalled && stepped < budget) pacer?.stall();
      // As in lockstep: only a tick that ran no frame can be a stall (T57).
      updateStatus(!stalled || stepped > 0);
    },

    onBytes(bytes: Uint8Array): void {
      try {
        const packet = applyPacket(table, bytes, mySlot);
        if (packet.player !== mySlot) {
          packet.inputs.forEach((_value, i) => dirty.add(packet.firstFrame + i));
          advanceConfirmed(packet.player);
          sampleLead(packet.player, packet.firstFrame + packet.inputs.length - 1);
        }
      } catch {
        // Malformed or foreign-version packets are dropped.
      }
    },

    resync(frame: number, state?: Uint8Array): void {
      catchUp = null;
      suppressRender(false);
      // Keep the local masks for frames after the snapshot: they were already
      // sent and the relay log holds them first-wins (T40).
      const own: number[] = [];
      for (let at = frame + 1; at < scheduleHead; at++) {
        const mask = ownMasks.get(at);
        if (mask === undefined) break;
        own.push(mask);
      }
      current = frame + 1;
      table.clear(current);
      history.clear();
      pendingHashes.clear();
      dirty.clear();
      frames.length = 0;
      scheduleHead = current;
      for (const player of players) confirmedThrough.set(player, frame);
      if (own.length > 0) {
        own.forEach((mask, i) => table.set(mySlot, current + i, mask));
        scheduleHead = current + own.length;
        frames.push(...own.slice(-MAX_FRAMES));
      }
      for (const player of players) advanceConfirmed(player);
      lead.clear();
      pacer?.reset();
      ring.splice(0, ring.length, { frame, state: state ?? core.save() });
      waitSince = null;
      lastEscalateAt = null;
      if (status === "waiting") {
        status = "running";
        deps.onStatus?.("running");
      }
    },

    leave(player: number, frame: number): void {
      table.leave(player, frame);
      lead.delete(player);
      advanceConfirmed(player);
      // The frames shown since then used a guess at the buttons it held.
      for (let at = frame; at < frontier(); at++) dirty.add(at);
    },

    finalState() {
      const mismatch = earliestMismatch() ?? Infinity;
      for (let i = ring.length - 1; i >= 0; i--) {
        const { frame, state } = ring[i]!;
        if (frame < mismatch && confirmedThroughFrame(frame)) return { frame, state };
      }
      return null;
    },

    pause(): void {
      paused = true;
      waitSince = null;
      lastEscalateAt = null;
    },

    resume(): void {
      paused = false;
      lead.clear();
      pacer?.reset();
      waitSince = null;
      lastEscalateAt = null;
      if (status === "waiting") {
        status = "running";
        deps.onStatus?.("running");
      }
    },

    paused: () => paused,
    frame: () => current,
    scheduledFrame: () => scheduleHead,
    status: () => status,
    stats: () => ({ ...stats }),
  };
}
