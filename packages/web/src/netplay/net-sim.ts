/**
 * Deterministic two-peer network simulation for the pacing tests (T55). Drives
 * the real lockstep/rollback loops over a virtual clock: each peer has its own
 * display refresh rate and start time, and packets take `oneWayMs` plus seeded
 * jitter, with seeded loss. Test support only; the app never imports it.
 */
import type { FrameInputs } from "../core/types";
import type { LockstepDeps, NetplayLoop } from "./lockstep";

export interface SimPeerOptions {
  /** Display refresh rate driving `tick` (requestAnimationFrame). */
  hz: number;
  /** When this peer's loop starts, ms. */
  startMs?: number;
  /** Browser hitches: no ticks run inside `[atMs, atMs + forMs)`. */
  hitches?: readonly { atMs: number; forMs: number }[];
}

export interface SimOptions {
  peers: readonly [SimPeerOptions, SimPeerOptions];
  oneWayMs: number;
  jitterMs?: number;
  loss?: number;
  inputDelay: number;
  durationMs: number;
  /** Measure only after this time, so start-up does not hide the steady state. */
  measureFromMs: number;
  /** Deliver packets that arrived before the peer's loop existed (match.ts). */
  bufferEarly?: boolean;
  /** Change the held buttons every this many ms (drives rollback). */
  inputChangeMs?: number;
  create: (deps: LockstepDeps & { core: SimCore }, slot: number) => NetplayLoop;
}

export interface SimCore {
  step(frame: number, inputs: FrameInputs): void;
  save(): Uint8Array;
  load(state: Uint8Array, frame: number): void;
}

export interface SimPeerResult {
  /** Mean time from sampling a button to the frame that uses it, ms. */
  inputLagMs: number;
  /** Frames advanced per second while measuring. */
  fps: number;
  /** Longest time without a newly reached frame while measuring, ms. */
  longestFreezeMs: number;
  /** Steps that re-simulated an already shown frame while measuring. */
  resimulated: number;
  /** Final inputs per frame, for a cross-peer determinism check. */
  history: Map<number, string>;
  /** Next frame to simulate when the run ended. */
  frame: number;
}

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

export function simulate(options: SimOptions): [SimPeerResult, SimPeerResult] {
  const rnd = random(1);
  const queue: { at: number; order: number; run: () => void }[] = [];
  let time = 0;
  let order = 0;
  const at = (when: number, run: () => void): void => {
    queue.push({ at: when, order: order++, run });
  };

  const peers = options.peers.map((peer, slot) => ({
    peer,
    slot,
    loop: null as NetplayLoop | null,
    early: [] as Uint8Array[],
    sentPackets: [] as Uint8Array[],
    sampledAt: new Map<number, number>(),
    history: new Map<number, string>(),
    lags: [] as number[],
    highest: -1,
    advancedAt: 0,
    freeze: 0,
    advanced: 0,
    resimulated: 0,
  }));
  type Peer = (typeof peers)[number];

  const receive = (to: Peer, bytes: Uint8Array): void => {
    if (to.loop) to.loop.onBytes(bytes);
    else if (options.bufferEarly) to.early.push(bytes);
  };

  const startPeer = (self: Peer): void => {
    const other = peers[1 - self.slot]!;
    const core: SimCore = {
      step(frame, inputs) {
        self.history.set(frame, inputs.join());
        const measuring = time >= options.measureFromMs;
        if (frame <= self.highest) {
          if (measuring) self.resimulated += 1;
          return;
        }
        self.highest = frame;
        if (measuring) {
          self.advanced += 1;
          self.freeze = Math.max(
            self.freeze,
            time - Math.max(self.advancedAt, options.measureFromMs),
          );
          const sampled = self.sampledAt.get(frame);
          if (sampled !== undefined) self.lags.push(time - sampled);
        }
        self.advancedAt = time;
      },
      save: () => new Uint8Array(1),
      load: () => {},
    };
    self.loop = options.create(
      {
        core,
        mySlot: self.slot,
        players: [0, 1],
        inputDelay: options.inputDelay,
        startFrame: 0,
        now: () => time,
        sendInput: (packet) => {
          self.sentPackets.push(packet);
          if (rnd() < (options.loss ?? 0)) return;
          const delay = options.oneWayMs + rnd() * (options.jitterMs ?? 0);
          at(time + delay, () => receive(other, packet));
        },
        // The relay's `input.resync`: the recorded inputs, one round trip later.
        onStall: () => {
          at(time + 2 * options.oneWayMs, () => {
            for (const packet of [...other.sentPackets]) receive(self, packet);
          });
        },
      },
      self.slot,
    );
    for (const packet of self.early.splice(0)) self.loop.onBytes(packet);

    const tick = (n: number): void => {
      const start = self.peer.startMs ?? 0;
      at(start + ((n + 1) * 1000) / self.peer.hz, () => tick(n + 1));
      const hitch = self.peer.hitches?.some(
        (h) => time >= h.atMs && time < h.atMs + h.forMs,
      );
      if (hitch) return;
      const loop = self.loop!;
      const before = loop.scheduledFrame();
      const held = Math.floor(time / (options.inputChangeMs ?? 200)) + self.slot;
      // Record the sample time first: the frame may step within this tick.
      for (let f = before; f < before + 16; f++) self.sampledAt.set(f, time);
      loop.tick(1 << (held % 4));
      for (let f = loop.scheduledFrame(); f < before + 16; f++) {
        self.sampledAt.delete(f);
      }
    };
    tick(0);
  };

  for (const self of peers) at(self.peer.startMs ?? 0, () => startPeer(self));
  for (;;) {
    let next = 0;
    for (let i = 1; i < queue.length; i++) {
      const a = queue[i]!;
      const b = queue[next]!;
      if (a.at < b.at || (a.at === b.at && a.order < b.order)) next = i;
    }
    const [event] = queue.splice(next, 1);
    if (!event || event.at > options.durationMs) break;
    time = event.at;
    event.run();
  }

  const seconds = (options.durationMs - options.measureFromMs) / 1000;
  const result = (self: Peer): SimPeerResult => ({
    inputLagMs: self.lags.reduce((sum, lag) => sum + lag, 0) / self.lags.length,
    fps: self.advanced / seconds,
    longestFreezeMs: Math.max(self.freeze, options.durationMs - self.advancedAt),
    resimulated: self.resimulated,
    history: self.history,
    frame: self.loop?.frame() ?? 0,
  });
  return [result(peers[0]!), result(peers[1]!)];
}
