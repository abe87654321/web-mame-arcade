/**
 * Netplay connection metrics (T28). Pure and clock-injected: it turns the input
 * stream into the numbers the dev overlay and adaptive-delay input need — per-peer
 * RTT (from the packet `ack_frame`), inter-arrival jitter, gap-counted loss and a
 * P2P-vs-relay source tally (docs/contracts/input-packet.md).
 *
 * Determinism: this is telemetry only. The injected `now()` never reaches
 * `core.step`, so a clock reading can never make two peers diverge.
 */

export type PacketSource = "p2p" | "relay";

/** The diagnostic fields of a decoded input packet. */
export interface PacketView {
  /** Highest frame the sender has received from us (docs/contracts). */
  ackFrame: number;
  /** Frame of the packet's oldest carried input. */
  firstFrame: number;
  /**
   * Frame of the packet's newest carried input. Optional for older callers;
   * defaults to `firstFrame` (a single-frame packet).
   */
  endFrame?: number;
}

/** Per-path packet counters (T54). */
export interface PathMetrics {
  /** Packets received over this path. */
  received: number;
  /** New frames this path skipped between packets (a gap estimate). */
  gaps: number;
  /** Highest firstFrame seen on this path. */
  highestFirst: number;
}

export interface PeerMetrics {
  slot: number;
  /**
   * Latest round-trip estimate from the packet `ack_frame`, in ms, or null.
   * Informational only: in lockstep the sender's ack is its own current frame,
   * not a real network RTT (T54).
   */
  rttMs: number | null;
  /** True when `rttMs` is the informational ack estimate (always true now). */
  rttInformational: boolean;
  /** Smoothed inter-arrival deviation in ms, or null with < 2 packets. */
  jitterMs: number | null;
  /** Frames still missing after both paths, past the grace window (T54). */
  lost: number;
  /** Alias of `lost`, so the dual-path meaning is explicit at call sites. */
  lostAfterBoth: number;
  received: number;
  p2p: number;
  relay: number;
  /** New frames skipped on the P2P path (gap estimate, not true loss). */
  p2pGaps: number;
  /** New frames skipped on the relay path (gap estimate, not true loss). */
  relayGaps: number;
  /** Packets that carried no frame not already seen on either path. */
  duplicates: number;
  p2pInfo: PathMetrics;
  relayInfo: PathMetrics;
}

export interface MetricsSnapshot {
  /** The simulated frame this snapshot was taken at (informational). */
  frame: number;
  /** Local frames whose send time was recorded (the RTT sample pool). */
  framesSent: number;
  /**
   * How many frames our scheduled input runs ahead of the simulation: the
   * button delay the player feels, 16.7 ms each. Filled in by the match (T55).
   */
  inputLeadFrames?: number;
  /** Every peer except our own slot, in ascending slot order. */
  peers: PeerMetrics[];
}

export interface MetricsDeps {
  mySlot: number;
  players: readonly number[];
  now: () => number;
  /**
   * Frames to keep undecided before declaring one lost on both paths. The
   * input packet repeats the last 8 frames, so a gap on one path is usually
   * filled by the other within that window (T54); default 8.
   */
  lossGraceFrames?: number;
}

export interface Metrics {
  /** Record when our own `frame` was scheduled, for a later RTT sample. */
  noteLocalFrame(frame: number, at?: number): void;
  /** Feed one decoded packet received from `player` over `source`. */
  onPeerPacket(
    player: number,
    packet: PacketView,
    source: PacketSource,
    at?: number,
  ): void;
  snapshot(frame: number): MetricsSnapshot;
  reset(): void;
}

interface PeerState {
  rttMs: number | null;
  jitterMs: number | null;
  received: number;
  p2p: number;
  relay: number;
  duplicates: number;
  p2pInfo: PathMetrics;
  relayInfo: PathMetrics;
  /** Newest frame seen on either path. */
  highestFrame: number;
  /** Frames up to this one have been classified (seen or lost). */
  finalisedThrough: number;
  /** Frames observed on either path (bounded; older ones are pruned). */
  seen: Set<number>;
  /**
   * Frames classified as lost after the grace window but still correctable by
   * a late packet on the other path. The count is `lostAfterBoth`.
   */
  lostFrames: Set<number>;
  lastArrival: number | null;
  lastDelta: number | null;
}

/** Keep at most this many local frame send-times (older acks are forgotten). */
const SENT_WINDOW = 512;
const JITTER_SMOOTHING = 0.9;
const DEFAULT_LOSS_GRACE_FRAMES = 8;
/** Bound the frame/loss sets so a long match cannot grow telemetry forever. */
const FRAME_WINDOW = 4096;

function freshPath(): PathMetrics {
  return { received: 0, gaps: 0, highestFirst: -1 };
}

function freshPeer(): PeerState {
  return {
    rttMs: null,
    jitterMs: null,
    received: 0,
    p2p: 0,
    relay: 0,
    duplicates: 0,
    p2pInfo: freshPath(),
    relayInfo: freshPath(),
    highestFrame: -1,
    finalisedThrough: -1,
    seen: new Set(),
    lostFrames: new Set(),
    lastArrival: null,
    lastDelta: null,
  };
}

export function createMetrics(deps: MetricsDeps): Metrics {
  const peers = new Map<number, PeerState>();
  /** frame -> local wall-clock time it was scheduled (insertion ordered). */
  const sentAt = new Map<number, number>();
  const lossGraceFrames = Math.max(
    0,
    Math.floor(deps.lossGraceFrames ?? DEFAULT_LOSS_GRACE_FRAMES),
  );
  let framesSent = 0;

  function ensure(player: number): PeerState {
    let state = peers.get(player);
    if (!state) {
      state = freshPeer();
      peers.set(player, state);
    }
    return state;
  }

  function pruneSent(): void {
    if (sentAt.size <= SENT_WINDOW) return;
    const excess = sentAt.size - SENT_WINDOW;
    let n = 0;
    for (const frame of sentAt.keys()) {
      sentAt.delete(frame);
      if (++n >= excess) break;
    }
  }

  return {
    noteLocalFrame(frame: number, at?: number): void {
      sentAt.set(frame, at ?? deps.now());
      framesSent += 1;
      pruneSent();
    },

    onPeerPacket(player, packet, source, at?: number): void {
      if (player === deps.mySlot) return;
      const nowAt = at ?? deps.now();
      const state = ensure(player);
      state.received += 1;
      if (source === "p2p") state.p2p += 1;
      else state.relay += 1;

      // Per-path gap estimate: a strictly forward jump means this path never
      // carried the frame as new data. It is not true loss while the other
      // path can still fill it (T54).
      const path = source === "p2p" ? state.p2pInfo : state.relayInfo;
      path.received += 1;
      if (path.highestFirst >= 0 && packet.firstFrame > path.highestFirst + 1) {
        path.gaps += packet.firstFrame - path.highestFirst - 1;
      }
      if (packet.firstFrame > path.highestFirst) {
        path.highestFirst = packet.firstFrame;
      }

      const firstFrame = packet.firstFrame;
      const endFrame = Math.max(firstFrame, packet.endFrame ?? firstFrame);
      // The very first frame we ever see is the baseline: earlier frames are
      // not "lost", we simply joined the stream there.
      if (state.highestFrame < 0) state.finalisedThrough = firstFrame - 1;

      let newFrames = false;
      for (let frame = firstFrame; frame <= endFrame; frame++) {
        if (!state.seen.has(frame)) {
          state.seen.add(frame);
          newFrames = true;
        }
        // A late packet on the other path can still rescue a frame that was
        // provisionally counted lost; remove it rather than double-count.
        state.lostFrames.delete(frame);
      }
      if (!newFrames) state.duplicates += 1;
      if (endFrame > state.highestFrame) state.highestFrame = endFrame;

      // Effective loss: a frame is only provisionally lost once both paths had
      // their chance and the grace window (the packet redundancy span) passed.
      // `lostFrames` keeps the decision reversible for a late packet.
      const finaliseThrough = state.highestFrame - lossGraceFrames;
      if (finaliseThrough > state.finalisedThrough) {
        for (
          let frame = state.finalisedThrough + 1;
          frame <= finaliseThrough;
          frame++
        ) {
          if (!state.seen.has(frame)) state.lostFrames.add(frame);
        }
        for (const frame of state.seen) {
          if (frame <= finaliseThrough) state.seen.delete(frame);
        }
        state.finalisedThrough = finaliseThrough;
      }

      // Keep the sets bounded on a long match; frames this old are no longer
      // correctable by the 8-frame redundancy anyway.
      while (state.seen.size > FRAME_WINDOW) {
        const oldest = state.seen.values().next().value;
        if (oldest === undefined) break;
        state.seen.delete(oldest);
      }
      while (state.lostFrames.size > FRAME_WINDOW) {
        const oldest = state.lostFrames.values().next().value;
        if (oldest === undefined) break;
        state.lostFrames.delete(oldest);
      }

      // RTT: the peer's ack names one of our frames; we timed when we sent it.
      const sent = sentAt.get(packet.ackFrame);
      if (sent !== undefined && nowAt >= sent) {
        state.rttMs = nowAt - sent;
      }

      // Jitter: smoothed deviation of inter-arrival gaps.
      if (state.lastArrival !== null) {
        const delta = nowAt - state.lastArrival;
        if (state.lastDelta !== null) {
          const deviation = Math.abs(delta - state.lastDelta);
          state.jitterMs =
            state.jitterMs === null
              ? deviation
              : state.jitterMs * JITTER_SMOOTHING +
                deviation * (1 - JITTER_SMOOTHING);
        }
        state.lastDelta = delta;
      }
      state.lastArrival = nowAt;
    },

    snapshot(frame: number): MetricsSnapshot {
      const list: PeerMetrics[] = [];
      for (const slot of [...deps.players].sort((a, b) => a - b)) {
        if (slot === deps.mySlot) continue;
        const state = peers.get(slot);
        const p2pInfo = state?.p2pInfo ?? freshPath();
        const relayInfo = state?.relayInfo ?? freshPath();
        const lost = state?.lostFrames.size ?? 0;
        list.push({
          slot,
          rttMs: state?.rttMs ?? null,
          rttInformational: true,
          jitterMs: state?.jitterMs ?? null,
          lost,
          lostAfterBoth: lost,
          received: state?.received ?? 0,
          p2p: state?.p2p ?? 0,
          relay: state?.relay ?? 0,
          p2pGaps: p2pInfo.gaps,
          relayGaps: relayInfo.gaps,
          duplicates: state?.duplicates ?? 0,
          p2pInfo: { ...p2pInfo },
          relayInfo: { ...relayInfo },
        });
      }
      return { frame, framesSent, peers: list };
    },

    reset(): void {
      peers.clear();
      sentAt.clear();
      framesSent = 0;
    },
  };
}
