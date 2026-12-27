/**
 * A whole match in memory: the real relay and one real `createMatch` per
 * player, over a virtual clock. The core is a stand-in whose state depends on
 * every input it was ever given, and which refuses out-of-order frames exactly
 * like the native frame gate, so two players that see different games end up
 * with different states. Test support only; the app never imports it.
 */
import { BUTTON_BITS } from "@wma/protocol";
import { createRelay, type ClosedLog, type RelayOut } from "../../../relay/src/relay.ts";
import type { Core, FrameInputs } from "../core/types";
import { createMatch, type LobbyState, type MatchStatus, type NetplayMatch } from "./match";
import { createViewer, type Viewer } from "./viewer";
import { FakeDataChannel, FakeWebSocket, fakeSocketFactory } from "./test-fakes";
import type {
  DataChannelLike,
  PeerConnectionLike,
  RtcFactory,
  SessionDescriptionLike,
} from "./types";

const TICK_MS = 1000 / 60;
const GAME = {
  driver: "gridlee",
  coreHash: "a".repeat(64),
  mameCommit: "b".repeat(40),
  romHash: "c".repeat(64),
  dips: {},
};

/** One step of the stand-in game: every input changes all later states. */
export function nextState(state: number, inputs: readonly number[]): number {
  let next = state;
  for (const mask of inputs) next = (Math.imul(next ^ mask, 16777619) + 1) >>> 0;
  return next;
}

export interface SimGame {
  core: Core;
  /** The game state after each frame, as last simulated. */
  states: Map<number, number>;
  inputs: Map<number, FrameInputs>;
}

function createGame(): SimGame {
  let state = 1;
  let next = 0;
  const states = new Map<number, number>();
  const inputs = new Map<number, FrameInputs>();
  const core = {
    load(bytes?: Uint8Array, frame?: number) {
      if (!bytes) return Promise.resolve();
      state = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0);
      next = (frame! + 1) >>> 0;
      return undefined;
    },
    step(frame: number, masks: FrameInputs) {
      if (frame !== next) return;
      state = nextState(state, masks);
      next = frame + 1;
      states.set(frame, state);
      inputs.set(frame, masks);
    },
    save() {
      const bytes = new Uint8Array(4);
      new DataView(bytes.buffer).setUint32(0, state);
      return bytes;
    },
    hash: () => state,
    readScore: () => 0,
    reset: () => {},
    destroy: () => {},
  };
  return { core: core as unknown as Core, states, inputs };
}

export interface SimPlayer extends SimGame {
  match: NetplayMatch;
  status: MatchStatus;
  lobby: LobbyState;
  events: string[];
  /** The buttons this player holds; by default they change all the time. */
  buttons: (now: number) => number;
  /** The browser does nothing until this time (a hang or a hidden tab). */
  hungUntil: number;
  /** Leave with the lobby button. */
  leave(): void;
  /** Close the tab or lose the machine: no code runs, only the socket closes. */
  vanish(): void;
}

export interface SimViewer extends SimGame {
  viewer: Viewer;
}

export function createRoomSim(options: { rollback?: boolean; oneWayMs?: number } = {}) {
  const oneWayMs = options.oneWayMs ?? 20;
  let time = 0;
  let order = 0;
  let connections = 0;
  const queue: { at: number; order: number; run: () => void }[] = [];
  const after = (ms: number, run: () => void): void => {
    queue.push({ at: time + ms, order: order++, run });
  };

  const logs: ClosedLog[] = [];
  const events: string[] = [];
  const relay = createRelay({
    verifier: { verify: (sub) => ({ sub, name: sub, exp: 9_999_999_999 }) },
    log: (event) => events.push(event),
    onLogClosed: (log) => logs.push(log),
    now: () => time,
  });
  const sockets = new Map<string, FakeWebSocket>();
  const dispatch = (out: RelayOut[]): void => {
    for (const entry of out) {
      const socket = sockets.get(entry.connectionId);
      const deliver = (data: string | Uint8Array): void =>
        after(oneWayMs, () => {
          if (socket?.readyState !== 1) return;
          socket.emitMessage(typeof data === "string" ? data : data.slice().buffer);
        });
      if ("message" in entry) {
        deliver(JSON.stringify(entry.message));
        for (const frame of entry.frames ?? []) deliver(frame);
      } else deliver(entry.binary);
    }
  };

  /** A socket to the relay; `hangUp` is what the network does when it closes. */
  function connect(): { socket: FakeWebSocket; hangUp: () => void } {
    const id = `c${connections++}`;
    const socket = new FakeWebSocket();
    let up = true;
    const hangUp = (): void => {
      if (!up) return;
      up = false;
      after(oneWayMs, () => {
        sockets.delete(id);
        dispatch(relay.leave(id));
      });
    };
    socket.send = (data) => {
      after(oneWayMs, () =>
        dispatch(
          typeof data === "string"
            ? relay.handle(id, JSON.parse(data))
            : relay.input(id, new Uint8Array(data)),
        ),
      );
    };
    const close = socket.close.bind(socket);
    socket.close = () => {
      hangUp();
      close();
    };
    sockets.set(id, socket);
    after(0, () => socket.open());
    return { socket, hangUp };
  }

  // Data channels connect directly: the pair of peer connections that answer
  // each other is found by the offer/answer the relay carries.
  const offers = new Map<string, SimPeer>();
  class SimPeer implements PeerConnectionLike {
    connectionState = "new";
    localDescription: SessionDescriptionLike | null = null;
    onicecandidate = null;
    ondatachannel: ((event: { channel: DataChannelLike }) => void) | null = null;
    channel: FakeDataChannel | null = null;
    link(channel: FakeDataChannel, to: () => FakeDataChannel | null): void {
      this.channel = channel;
      channel.readyState = "connecting";
      channel.send = (data) =>
        after(oneWayMs, () => {
          const remote = to();
          if (remote?.readyState === "open") remote.emitMessage(data);
        });
    }
    remote: SimPeer | null = null;
    createDataChannel(label: string): DataChannelLike {
      const channel = new FakeDataChannel(label);
      this.link(channel, () => this.remote?.channel ?? null);
      return channel;
    }
    async createOffer() {
      const sdp = `offer-${offers.size}`;
      offers.set(sdp, this);
      return { type: "offer" as const, sdp };
    }
    async createAnswer() {
      return { type: "answer" as const, sdp: "answer" };
    }
    async setLocalDescription(description: SessionDescriptionLike): Promise<void> {
      this.localDescription = description;
    }
    async setRemoteDescription(description: { type: string; sdp?: string }): Promise<void> {
      if (description.type !== "offer") return;
      const offerer = offers.get(description.sdp ?? "")!;
      const channel = new FakeDataChannel("input");
      this.link(channel, () => offerer.channel);
      this.remote = offerer;
      offerer.remote = this;
      this.ondatachannel?.({ channel });
      after(oneWayMs, () => {
        channel.open();
        offerer.channel?.open();
      });
    }
    async addIceCandidate(): Promise<void> {}
    async getStats() {
      return { forEach: () => {} };
    }
    close(): void {
      this.channel?.close();
      this.connectionState = "closed";
    }
  }
  const factory: RtcFactory = {
    createPeerConnection: () => new SimPeer() as unknown as PeerConnectionLike,
  };

  const blobs = new Map<string, Uint8Array>();
  const wait = (): Promise<void> =>
    new Promise((resolve) => after(2 * oneWayMs, resolve));
  const fetchSnapshot = async (url: string): Promise<Uint8Array> => {
    await wait();
    return blobs.get(url)!;
  };

  const everyTick = (run: () => boolean): void => {
    const tick = (): void => {
      if (run()) after(TICK_MS, tick);
    };
    after(TICK_MS, tick);
  };

  async function run(ms: number): Promise<void> {
    const end = time + ms;
    for (;;) {
      let next = -1;
      queue.forEach((event, i) => {
        const best = queue[next];
        if (!best || event.at < best.at || (event.at === best.at && event.order < best.order)) {
          next = i;
        }
      });
      if (next < 0 || queue[next]!.at > end) break;
      const [event] = queue.splice(next, 1);
      time = event!.at;
      event!.run();
      // Let promises settle before the clock moves on.
      for (let i = 0; i < 12; i++) await Promise.resolve();
    }
    time = end;
  }

  function join(name: string): SimPlayer {
    const game = createGame();
    const { socket, hangUp } = connect();
    let gone = false;
    const player = {
      ...game,
      status: "connecting",
      events: [],
      buttons: (now) =>
        1 << ((Math.floor(now / 130) + name.length) % Object.keys(BUTTON_BITS).length),
      hungUntil: 0,
      leave: () => {
        gone = true;
        player.match.close();
      },
      vanish: () => {
        gone = true;
        socket.readyState = 3;
        hangUp();
      },
    } as Partial<SimPlayer> as SimPlayer;
    player.match = createMatch({
      core: game.core,
      config: {
        relayUrl: "ws://relay.test/ws",
        token: name,
        room: "r",
        role: "player",
        iceServers: [],
      },
      socketFactory: fakeSocketFactory(socket),
      factory,
      game: GAME,
      now: () => time,
      frameMs: TICK_MS,
      inputDelay: 2,
      rollback: options.rollback ?? false,
      createSnapshot: async (state) => {
        await wait();
        const url = `blob://${blobs.size}`;
        blobs.set(url, state.slice());
        return url;
      },
      fetchSnapshot,
      onStatus: (status) => (player.status = status),
      onLobby: (lobby) => (player.lobby = lobby),
      log: (event) => player.events.push(event),
    });
    everyTick(() => {
      if (gone) return false;
      if (time >= player.hungUntil) player.match.tick(player.buttons(time));
      return true;
    });
    return player;
  }

  function watch(name: string): SimViewer {
    const game = createGame();
    const viewer = createViewer({
      core: game.core,
      config: { relayUrl: "ws://relay.test/ws", token: name, room: "r" },
      socketFactory: fakeSocketFactory(connect().socket),
      now: () => time,
      // Longer than the host's snapshot interval, so playback starts right at the
      // snapshot instead of skipping ahead of it.
      bufferMs: 6000,
      fetchSnapshot,
    });
    everyTick(() => {
      viewer.tick(time);
      return true;
    });
    return { ...game, viewer };
  }

  /** Seat `names`, ready everyone and start the match. */
  async function start(...names: string[]): Promise<SimPlayer[]> {
    const players: SimPlayer[] = [];
    for (const name of names) {
      players.push(join(name));
      await run(200);
    }
    for (const player of players) player.match.setReady(true);
    await run(200);
    if (!players[0]!.match.start()) throw new Error("the match could not start");
    await run(3000);
    return players;
  }

  return { run, join, watch, start, logs, relayEvents: events, now: () => time };
}

/** The first frame both simulated with a different result, or null. */
export function firstDifference(a: SimGame, b: SimGame, from = 0): number | null {
  for (const [frame, state] of [...a.states].sort(([x], [y]) => x - y)) {
    const other = b.states.get(frame);
    if (frame >= from && other !== undefined && other !== state) return frame;
  }
  return null;
}
