import { describe, expect, it, vi } from "vitest";
import { encodeInput } from "@wma/protocol";
import type { Core, FrameInputs } from "../core/types";
import { FakeWebSocket, fakeSocketFactory } from "./test-fakes";
import { createViewer, type ViewerStatus } from "./viewer";

function fakeCore() {
  const steps: { frame: number; inputs: FrameInputs }[] = [];
  return {
    steps,
    load: vi.fn(),
    step(frame: number, inputs: FrameInputs) {
      steps.push({ frame, inputs });
    },
    save: vi.fn(() => new Uint8Array()),
    hash: vi.fn(() => 0),
    readScore: vi.fn(),
    reset: vi.fn(),
    destroy: vi.fn(),
  } as unknown as Core & { steps: { frame: number; inputs: FrameInputs }[] };
}

const config = { relayUrl: "ws://relay.test/ws", token: "jwt", room: "r" };

function viewerState(snapshot: unknown = null) {
  return {
    t: "viewer.state",
    room: "r",
    driver: "gridlee",
    coreHash: "a".repeat(64),
    mameCommit: "b".repeat(40),
    romHash: "c".repeat(64),
    dips: {},
    startFrame: 0,
    inputDelay: 2,
    players: [
      { slot: 0, name: "p0" },
      { slot: 1, name: "p1" },
    ],
    snapshot,
    video: false,
  };
}

function bytes(player: number, firstFrame: number, inputs: number[]): ArrayBuffer {
  return encodeInput({ version: 1, player, ackFrame: 0, firstFrame, inputs })
    .buffer as ArrayBuffer;
}

function harness(overrides: Partial<Parameters<typeof createViewer>[0]> = {}) {
  const socket = new FakeWebSocket();
  const core = fakeCore();
  const statuses: ViewerStatus[] = [];
  const viewer = createViewer({
    core,
    config,
    socketFactory: fakeSocketFactory(socket),
    now: () => 0,
    bufferMs: 60,
    frameMs: 20,
    onStatus: (status) => statuses.push(status),
    ...overrides,
  });
  socket.open();
  return { socket, core, viewer, statuses };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe("createViewer", () => {
  it("joins the relay as a viewer", () => {
    const { socket } = harness();
    expect(socket.sent).toContain(
      JSON.stringify({ t: "room.join", room: "r", role: "viewer", token: "jwt" }),
    );
  });

  it("boots from the start when the match starts with it watching", async () => {
    const { socket, core, viewer } = harness();
    await flush();
    socket.emitMessage(JSON.stringify(viewerState(null)));
    await flush();

    expect(viewer.status()).toBe("buffering");
    // Both players, mask 0x10; the buffer is three frames.
    socket.emitMessage(bytes(0, 0, [0x10, 0x10, 0x10, 0x10, 0x10, 0x10]));
    socket.emitMessage(bytes(1, 0, [0x10, 0x10, 0x10, 0x10, 0x10, 0x10]));

    for (const now of [0, 20, 40]) viewer.tick(now);
    const inputs = [0x10, 0x10, 0, 0];
    expect(core.steps).toEqual([0, 1, 2].map((frame) => ({ frame, inputs })));
    expect(viewer.status()).toBe("playing");
    expect(viewer.frame()).toBe(3);
  });

  it("asks for a fresh page when the next match starts in the room (T57)", async () => {
    const onNewMatch = vi.fn();
    const { socket, viewer } = harness({ onNewMatch });
    await flush();
    socket.emitMessage(JSON.stringify(viewerState(null)));
    await flush();
    expect(onNewMatch).not.toHaveBeenCalled();
    socket.emitMessage(JSON.stringify(viewerState(null)));
    expect(onNewMatch).toHaveBeenCalledOnce();
    viewer.close();
  });

  it("loads the host snapshot and resumes just after it", async () => {
    const snapshotBytes = new Uint8Array([7, 7, 7]);
    const fetchSnapshot = vi.fn(async () => snapshotBytes);
    const { socket, core, viewer } = harness({ fetchSnapshot });
    await flush();
    socket.emitMessage(
      JSON.stringify(
        viewerState({ frame: 120, blobUrl: "http://relay/rooms/r/snapshot/1" }),
      ),
    );
    await flush();

    expect(fetchSnapshot).toHaveBeenCalledWith("http://relay/rooms/r/snapshot/1");
    expect(core.load).toHaveBeenCalledWith(snapshotBytes, 120);

    socket.emitMessage(bytes(0, 121, [0x20, 0x20, 0x20, 0x20, 0x20, 0x20]));
    socket.emitMessage(bytes(1, 121, [0x20, 0x20, 0x20, 0x20, 0x20, 0x20]));
    viewer.tick(0);
    viewer.tick(1000);
    expect(core.steps[0]?.frame).toBeGreaterThanOrEqual(121);
  });

  it("buffers catch-up frames that arrive before the snapshot load resolves", async () => {
    const snapshotBytes = new Uint8Array([7, 7]);
    let resolveFetch: (bytes: Uint8Array) => void = () => {};
    const fetchSnapshot = vi.fn(
      () => new Promise<Uint8Array>((resolve) => (resolveFetch = resolve)),
    );
    const { socket, core, viewer } = harness({ fetchSnapshot });
    await flush();
    socket.emitMessage(
      JSON.stringify(viewerState({ frame: 120, blobUrl: "http://relay/s" })),
    );
    await flush();
    // The relay sends catch-up right after viewer.state, before the fetch ends.
    socket.emitMessage(bytes(0, 121, [0x20, 0x20, 0x20, 0x20, 0x20, 0x20]));
    socket.emitMessage(bytes(1, 121, [0x20, 0x20, 0x20, 0x20, 0x20, 0x20]));
    resolveFetch(snapshotBytes);
    await flush();

    viewer.tick(0);
    viewer.tick(1000);
    expect(core.steps.length).toBeGreaterThan(0);
    expect(core.steps[0]?.frame).toBeGreaterThanOrEqual(121);
  });

  it("asks for another snapshot when one cannot be loaded (T74)", async () => {
    const fetchSnapshot = vi
      .fn(async () => new Uint8Array([7]))
      .mockRejectedValueOnce(new Error("404"));
    const { socket, core, viewer } = harness({ fetchSnapshot });
    const handshake = JSON.stringify(viewerState({ frame: 120, blobUrl: "http://relay/s" }));
    const asked = () => socket.sent.filter((m) => String(m).includes("viewer.snapshot.request"));
    await flush();
    socket.emitMessage(handshake);
    await flush();
    viewer.tick(500);
    expect(asked()).toHaveLength(0);
    viewer.tick(1000);
    viewer.tick(2000);
    expect(asked()).toHaveLength(1);
    socket.emitMessage(handshake);
    await flush();
    expect(core.load).toHaveBeenCalledOnce();
    expect(viewer.status()).toBe("buffering");
  });

  it("reports its delay and version every two seconds (T80)", async () => {
    const { socket, viewer } = harness({ version: "abc" });
    await flush();
    socket.emitMessage(JSON.stringify(viewerState()));
    const reports = () =>
      socket.sent.map((m) => JSON.parse(String(m))).filter((m) => m.t === "viewer.stats");
    // 20 ms frames: inputs for 150 frames, so the last second has none.
    for (let i = 0; i < 200; i++) {
      if (i < 150) for (const p of [0, 1]) socket.emitMessage(bytes(p, i, [0]));
      viewer.tick(i * 20);
      if (i === 90) expect(reports()).toHaveLength(0);
    }
    for (let i = 200; i < 210; i++) viewer.tick(i * 20);
    expect(reports()).toHaveLength(2);
    const [first, second] = reports();
    // One extra step: the reserve turned out one frame bigger than needed.
    expect(first).toMatchObject({ version: "abc", steps: 101, refreshes: 100, stops: 0, longest: 20 });
    expect(first.newest - first.frame).toBeLessThanOrEqual(3);
    expect(second).toMatchObject({ frame: 149, newest: 149, stops: 1 });
    expect(second.longest).toBeGreaterThan(900);
  });

  it("stops the core's second drawing of each frame but keeps the sound (T80)", async () => {
    const { socket, core, viewer } = harness();
    core.setSilent = vi.fn();
    core.setMuted = vi.fn();
    await flush();
    socket.emitMessage(JSON.stringify(viewerState()));
    for (const p of [0, 1]) socket.emitMessage(bytes(p, 0, [0, 0, 0, 0, 0, 0]));
    for (let i = 0; i < 5; i++) viewer.tick(i * 20);
    expect(core.setSilent).toHaveBeenCalledExactlyOnceWith(true);
    expect(core.setMuted).toHaveBeenCalledExactlyOnceWith(false);
  });

  describe("connection lost (T82)", () => {
    function phone() {
      const sockets: FakeWebSocket[] = [];
      const core = fakeCore();
      const onNewMatch = vi.fn();
      const viewer = createViewer({
        core,
        config,
        socketFactory: {
          create: () => {
            sockets.push(new FakeWebSocket());
            return sockets.at(-1)!;
          },
        },
        now: () => 0,
        frameMs: 20,
        fetchSnapshot: async () => new Uint8Array([7]),
        onNewMatch,
      });
      let at = 0;
      /** Let `ms` pass; with `from`, inputs come in on the newest socket. */
      const run = async (ms: number, from?: number): Promise<void> => {
        for (let end = at + ms; at < end; at += 20) {
          if (from !== undefined) {
            for (const p of [0, 1]) sockets.at(-1)!.emitMessage(bytes(p, from, [0]));
            from += 1;
          }
          viewer.tick(at);
          await flush();
        }
      };
      const watch = async (frame: number): Promise<void> => {
        sockets.at(-1)!.open();
        sockets
          .at(-1)!
          .emitMessage(JSON.stringify(viewerState({ frame, blobUrl: "http://relay/s" })));
        await flush();
      };
      return { sockets, core, viewer, onNewMatch, run, watch };
    }

    it("joins again and goes on from a new state", async () => {
      const { sockets, core, viewer, run, watch } = phone();
      await watch(100);
      await run(1000, 101);
      expect(viewer.status()).toBe("playing");
      sockets[0]!.close();
      expect(viewer.status()).toBe("disconnected");
      await run(1100);
      expect(sockets).toHaveLength(2);
      await watch(300);
      await run(1000, 301);
      expect(viewer.status()).toBe("playing");
      expect(core.steps.at(-1)!.frame).toBeGreaterThan(340);
      // The old connection has no say any more.
      sockets[0]!.onclose?.();
      expect(viewer.status()).toBe("playing");
    });

    it("notices a connection that went silent, but waits during a pause", async () => {
      const { sockets, viewer, run, watch } = phone();
      await watch(100);
      await run(1000, 101);
      sockets[0]!.emitMessage(JSON.stringify({ t: "player.pause", paused: true, player: 0 }));
      await run(8000);
      expect(sockets).toHaveLength(1);
      sockets[0]!.emitMessage(JSON.stringify({ t: "player.pause", paused: false, player: 0 }));
      await run(4000);
      expect(sockets).toHaveLength(1);
      await run(1500);
      expect(sockets).toHaveLength(2);
      expect(viewer.status()).toBe("disconnected");
      // No answer to that one either.
      await run(5500);
      expect(sockets).toHaveLength(3);
    });

    it("opens a fresh page for a match that starts just then", async () => {
      const { sockets, onNewMatch, run, watch } = phone();
      await watch(100);
      await run(1000, 101);
      sockets[0]!.close();
      await run(1100);
      sockets[1]!.open();
      sockets[1]!.emitMessage(JSON.stringify(viewerState()));
      expect(onNewMatch).toHaveBeenCalledOnce();
    });

    it("stays closed after the match or the page has ended", async () => {
      const { sockets, viewer, run, watch } = phone();
      await watch(100);
      await run(1000, 101);
      viewer.close();
      await run(8000);
      expect(sockets).toHaveLength(1);
    });
  });

  it("destroys the core on close", () => {
    const { core, viewer } = harness();
    viewer.close();
    expect(core.destroy).toHaveBeenCalledOnce();
  });

  it("reports connecting, then ended when the room ends", async () => {
    const { socket, viewer, statuses } = harness();
    expect(viewer.status()).toBe("connecting");
    await flush();
    socket.emitMessage(
      JSON.stringify({
        t: "room.state",
        room: "r",
        self: null,
        players: [{ slot: 0, name: "p0", ready: false }],
        game: "gridlee",
        coreHash: "a".repeat(64),
        romHash: "c".repeat(64),
        dips: {},
        status: "ended",
      }),
    );
    await flush();
    expect(viewer.status()).toBe("ended");
    expect(statuses).toContain("ended");
  });

  it("reports disconnected when the socket closes", async () => {
    const { socket, viewer } = harness();
    await flush();
    socket.close();
    expect(viewer.status()).toBe("disconnected");
  });

  it("subscribes on livekit.access and stops on video.set{false} (T41)", async () => {
    const start = vi.fn(async () => {});
    const stop = vi.fn();
    const subscriber = { start, stop } as unknown as import("./video").VideoSubscriber;
    const onVideo = vi.fn();
    const { socket, viewer } = harness({ video: subscriber, onVideo });
    await flush();
    socket.emitMessage(
      JSON.stringify({
        t: "livekit.access",
        url: "wss://lk",
        room: "r",
        token: "lk-jwt",
      }),
    );
    await flush();
    expect(start).toHaveBeenCalledWith("wss://lk", "lk-jwt", expect.any(Function));
    socket.emitMessage(JSON.stringify({ t: "video.set", enabled: false }));
    await flush();
    expect(stop).toHaveBeenCalled();
    expect(onVideo).toHaveBeenCalledWith(null);
    viewer.close();
  });

  it("merges a relayed score.live into the scoreboard (T32)", async () => {
    const onScores = vi.fn();
    const { socket, viewer } = harness({ onScores });
    await flush();
    socket.emitMessage(
      JSON.stringify({ t: "score.live", player: 1, score: 4200, frame: 90 }),
    );
    await flush();
    expect(viewer.scores()).toEqual([{ slot: 1, score: 4200 }]);
    expect(onScores).toHaveBeenCalledWith([{ slot: 1, score: 4200 }]);
    viewer.close();
  });

  it("stops the subscriber on close (T41)", async () => {
    const stop = vi.fn();
    const subscriber = {
      start: vi.fn(async () => {}),
      stop,
    } as unknown as import("./video").VideoSubscriber;
    const { viewer } = harness({ video: subscriber });
    viewer.close();
    expect(stop).toHaveBeenCalled();
  });
});
