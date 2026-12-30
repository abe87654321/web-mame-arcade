import { describe, expect, it, vi } from "vitest";
import type { FrameInputs } from "../core/types";
import { buildInputPacket } from "./inputs";
import { createEncoder } from "./pyrowave";
import {
  askForMusic,
  createGuestInput,
  createStream,
  repeatSound,
  type StreamDeps,
  type StreamPeerConnection,
  type StreamRole,
  type StreamState,
} from "./stream";
import { decodeInput } from "@wma/protocol";
import {
  FakeDataChannel,
  FakePeerConnection,
  FakeWebSocket,
  fakeSocketFactory,
} from "./test-fakes";
import type { SessionDescriptionLike } from "./types";

let sessions = 0;

class FakeStreamPc extends FakePeerConnection {
  readonly id = String(++sessions);
  ontrack: StreamPeerConnection["ontrack"] = null;
  onconnectionstatechange: (() => void) | null = null;
  readonly senders: Record<string, { track: unknown; params: RTCRtpSendParameters }> = {};

  addTransceiver(kind: "video" | "audio") {
    const entry = {
      track: null as unknown,
      params: { encodings: [{}] } as unknown as RTCRtpSendParameters,
    };
    this.senders[kind] = entry;
    return {
      sender: {
        replaceTrack: async (track: unknown) => {
          entry.track = track;
        },
        getParameters: () => entry.params,
        setParameters: async (params: RTCRtpSendParameters) => {
          entry.params = params;
        },
      },
    };
  }

  override async createOffer(): Promise<SessionDescriptionLike> {
    return { type: "offer", sdp: `v=0\r\no=- ${this.id} 2 IN IP4 127.0.0.1\r\n` };
  }

  override async createAnswer(): Promise<SessionDescriptionLike> {
    return { type: "answer", sdp: `v=0\r\no=- ${this.id} 2 IN IP4 127.0.0.1\r\n` };
  }
}

const videoTrack = (width: number, height: number): MediaStreamTrack =>
  ({ kind: "video", getSettings: () => ({ width, height }) }) as MediaStreamTrack;

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function harness(overrides: Partial<StreamDeps> = {}) {
  const socket = new FakeWebSocket();
  const pcs: FakeStreamPc[] = [];
  const roles: StreamRole[] = [];
  const states: StreamState[] = [];
  let time = 0;
  const stream = createStream({
    config: { relayUrl: "ws://relay.test/ws", token: "jwt", room: "r", iceServers: [] },
    watch: false,
    seats: 2,
    socketFactory: fakeSocketFactory(socket),
    createPeerConnection: () => {
      const pc = new FakeStreamPc();
      pcs.push(pc);
      return pc as unknown as StreamPeerConnection;
    },
    now: () => time,
    getVideoTrack: () => videoTrack(640, 480),
    getAudioTrack: () => null,
    onRole: (role) => roles.push(role),
    onState: (state) => states.push(state),
    ...overrides,
  });
  socket.open();
  const receive = async (message: Record<string, unknown>): Promise<void> => {
    socket.emitMessage(JSON.stringify(message));
    await flush();
  };
  return {
    socket,
    pcs,
    roles,
    states,
    stream,
    receive,
    room: (self: number | null, slots: number[]) =>
      receive({
        t: "room.state",
        room: "r~stream",
        self,
        players: slots.map((slot) => ({ slot, name: `p${slot}`, ready: false })),
        game: null,
        coreHash: null,
        romHash: null,
        dips: {},
        status: "waiting",
      }),
    signals: () =>
      socket.sent
        .filter((m): m is string => typeof m === "string")
        .map((m) => JSON.parse(m) as { t: string; to?: number; sdp?: SessionDescriptionLike })
        .filter((m) => m.t === "rtc.signal"),
    advance: (ms: number) => {
      time += ms;
    },
  };
}

function buttons(sample: number, masks: number[]): ArrayBuffer {
  return buildInputPacket({ player: 1, ackFrame: 0, frames: masks, endFrame: sample })
    .buffer as ArrayBuffer;
}

function recorder() {
  const steps: { frame: number; inputs: FrameInputs }[] = [];
  return {
    steps,
    step: (frame: number, inputs: FrameInputs) => {
      steps.push({ frame, inputs });
    },
  };
}

describe("createStream host", () => {
  it("joins a separate room, hosts as the lowest slot and offers on request", async () => {
    const h = harness();
    expect(JSON.parse(h.socket.sent[0] as string)).toMatchObject({ room: "r~stream" });
    await h.room(0, [0]);
    expect(h.roles).toEqual(["host"]);
    expect(h.stream.state().status).toBe("waiting-for-guests");

    await h.room(0, [0, 1]);
    await h.receive({ t: "rtc.signal", from: 1, to: 0 });

    expect(h.signals()).toHaveLength(1);
    expect(h.signals()[0]).toMatchObject({ to: 1, sdp: { type: "offer" } });
    expect(h.pcs[0]!.senders.video!.track).toMatchObject({ contentHint: "motion" });
    h.pcs[0]!.dataChannels[0]!.open();
    expect(h.stream.state().status).toBe("playing");
    expect(h.pcs[0]!.senders.video!.params.degradationPreference).toBe("maintain-framerate");
  });

  it("steps one game with its own and the guest's buttons, paced at 60 Hz", async () => {
    const h = harness();
    await h.room(0, [0, 1]);
    const core = recorder();
    h.stream.setCore(core);
    h.pcs[0]!.dataChannels[0]!.emitMessage(buttons(0, [0x20]));

    // One second of a 144 Hz display.
    for (let i = 0; i < 144; i++) {
      h.stream.tick(0x01);
      h.advance(1000 / 144);
    }

    expect(core.steps[0]).toEqual({ frame: 0, inputs: [0x01, 0x20, 0, 0] });
    expect(core.steps.length).toBeGreaterThanOrEqual(59);
    expect(core.steps.length).toBeLessThanOrEqual(61);
    expect(core.steps.map((s) => s.frame)).toEqual(core.steps.map((_, i) => i));
  });

  it("exchanges messages with a seated guest and lets the page change its buttons (T83)", async () => {
    const got: unknown[] = [];
    const h = harness({
      messages: {
        onMessage: (from, data) => got.push([from, data]),
        onClose: (from) => got.push([from, "gone"]),
      },
      buttons: (slot, _frame, held) => (slot === 1 ? held | 0x40 : held),
    });
    await h.room(0, [0, 1]);
    const core = recorder();
    h.stream.setCore(core);
    h.stream.tick(0);
    h.advance(17);
    // Its page is silent, so nobody presses anything for it.
    h.stream.tick(0);
    expect(core.steps.at(-1)!.inputs).toEqual([0, 0, 0, 0]);
    h.pcs[0]!.dataChannels[0]!.emitMessage(buttons(0, [0x20]));
    h.advance(17);
    h.stream.tick(1);
    expect(core.steps.at(-1)!.inputs).toEqual([1, 0x60, 0, 0]);

    const channel = new FakeDataChannel("stream-messages");
    h.pcs[0]!.ondatachannel!({ channel });
    for (const data of ['{"t":"coin"}', "not json", new ArrayBuffer(4), `"${"x".repeat(3000)}"`]) {
      channel.onmessage!({ data });
    }
    h.stream.message({ t: "state" }, 1);
    h.stream.message({ t: "state" }, 2);
    expect(channel.sent).toEqual(['{"t":"state"}']);
    await h.room(0, [0]);
    channel.onmessage!({ data: '{"t":"late"}' });
    expect(got).toEqual([[1, { t: "coin" }], [1, "gone"]]);
  });

  it("does not let a watcher send messages (T83)", async () => {
    const got: unknown[] = [];
    const h = harness({ messages: { onMessage: (from) => got.push(from) } });
    await h.room(0, [0]);
    await h.receive({ t: "rtc.signal", from: 9, to: 0 });
    const channel = new FakeDataChannel("stream-messages");
    h.pcs[0]!.ondatachannel!({ channel });
    channel.onmessage?.({ data: '{"t":"coin"}' });
    expect(got).toEqual([]);
  });

  it("attaches audio that starts after the guest connected", async () => {
    let audio: MediaStreamTrack | null = null;
    const h = harness({ getAudioTrack: () => audio });
    await h.room(0, [0, 1]);
    h.stream.tick(0);
    expect(h.pcs[0]!.senders.audio!.track).toBeNull();
    audio = { kind: "audio" } as MediaStreamTrack;
    h.advance(1000);
    h.stream.tick(0);
    expect(h.pcs[0]!.senders.audio!.track).toBe(audio);
  });

  it("sends about twice the game's own size, whatever the host's window (T66)", async () => {
    let size: [number, number] = [810, 1080];
    const h = harness({
      getVideoTrack: () =>
        ({
          kind: "video",
          getSettings: () => ({ width: size[0], height: size[1] }),
        }) as MediaStreamTrack,
    });
    await h.room(0, [0, 1]);
    h.pcs[0]!.dataChannels[0]!.open();
    await flush();
    const scale = () => h.pcs[0]!.senders.video!.params.encodings[0]!.scaleResolutionDownBy;
    expect(scale()).toBe(810 / 480);

    // The host's window changes; a small one is never blown up.
    for (const [next, want] of [
      [[1440, 1080], 1080 / 480],
      [[320, 240], 1],
    ] as [[number, number], number][]) {
      size = next;
      h.advance(1000);
      h.stream.tick(0);
      await flush();
      expect(scale()).toBe(want);
    }
  });

  describe("codec (T66)", () => {
    const VP8 = { mimeType: "video/VP8", clockRate: 90000 };
    const H264 = { mimeType: "video/H264", clockRate: 90000, sdpFmtpLine: "packetization-mode=1" };

    /** A host whose encoder needs the given ms per frame, run for 15 seconds. */
    async function host(cost: { VP8: number; H264: number }, codecs = [VP8, H264]) {
      const h = harness();
      await h.room(0, [0, 1]);
      const pc = h.pcs[0]!;
      const sender = pc.senders.video!;
      sender.params = { ...sender.params, codecs } as RTCRtpSendParameters;
      const codec = () =>
        (sender.params.encodings[0] as { codec?: RTCRtpCodec }).codec?.mimeType ?? "video/VP8";
      let frames = 0;
      let seconds = 0;
      pc.getStats = async () => ({
        forEach: (cb: (report: Record<string, unknown>) => void) => {
          cb({ type: "outbound-rtp", kind: "video", codecId: "c", framesEncoded: frames, totalEncodeTime: seconds });
          cb({ type: "codec", id: "c", mimeType: codec() });
        },
      });
      const used = new Set<string>();
      pc.dataChannels[0]!.open();
      for (let i = 0; i < 15; i++) {
        frames += 60;
        seconds += (60 * (codec() === "video/H264" ? cost.H264 : cost.VP8)) / 1000;
        used.add(codec());
        h.advance(1000);
        h.stream.tick(0);
        await flush();
      }
      return { used: [...used], codec: codec() };
    }

    it("keeps H.264 where it encodes faster", async () => {
      expect(await host({ VP8: 8, H264: 3 })).toEqual({
        used: ["video/VP8", "video/H264"],
        codec: "video/H264",
      });
    });

    it("goes back when it does not", async () => {
      expect(await host({ VP8: 4, H264: 9 })).toEqual({
        used: ["video/VP8", "video/H264"],
        codec: "video/VP8",
      });
    });

    it("never tries what the guest cannot decode", async () => {
      expect(await host({ VP8: 8, H264: 3 }, [VP8])).toEqual({
        used: ["video/VP8"],
        codec: "video/VP8",
      });
    });
  });

  it("ignores an answer to an offer it has replaced", async () => {
    const h = harness();
    await h.room(0, [0, 1]);
    await h.receive({ t: "rtc.signal", from: 1, to: 0 }); // the guest reloaded
    expect(h.pcs).toHaveLength(2);
    expect(h.pcs[0]!.closes).toBe(1);
    const answerTo = (pc: FakeStreamPc) => ({
      t: "rtc.signal",
      from: 1,
      to: 0,
      sdp: { type: "answer", sdp: `v=0\r\na=x-wma-offer:${pc.id}\r\n` },
    });
    await h.receive(answerTo(h.pcs[0]!));
    expect(h.pcs[1]!.remoteDescriptions).toHaveLength(0);
    await h.receive(answerTo(h.pcs[1]!));
    expect(h.pcs[1]!.remoteDescriptions).toHaveLength(1);
  });

  it("drops a guest that leaves, with its buttons", async () => {
    const h = harness();
    await h.room(0, [0, 1]);
    const core = recorder();
    h.stream.setCore(core);
    h.pcs[0]!.dataChannels[0]!.emitMessage(buttons(0, [0x20]));
    await h.room(0, [0]);
    h.stream.tick(0);
    expect(h.pcs[0]!.closes).toBe(1);
    expect(core.steps[0]?.inputs).toEqual([0, 0, 0, 0]);
  });
});

describe("stream sound", () => {
  it("asks for stereo music and keeps the browser's other settings", () => {
    const sdp = [
      "m=audio 9 UDP/TLS/RTP/SAVPF 63 111",
      "a=rtpmap:63 red/48000/2",
      "a=fmtp:63 111/111",
      "a=rtpmap:111 opus/48000/2",
      "a=fmtp:111 minptime=10;useinbandfec=1",
      "",
    ].join("\r\n");
    expect(askForMusic(sdp)).toBe(
      sdp.replace(
        "minptime=10;useinbandfec=1",
        "minptime=10;stereo=1;sprop-stereo=1;maxaveragebitrate=128000;useinbandfec=1",
      ),
    );
    expect(askForMusic("v=0\r\n")).toBe("v=0\r\n");
  });

  it("prefers sending sound twice where the browser can", () => {
    const codec = (mimeType: string) => ({ mimeType, clockRate: 48_000 });
    const names = (types: string[]) => repeatSound(types.map(codec)).map((c) => c.mimeType);
    expect(names(["audio/opus", "audio/red", "audio/PCMU"])).toEqual([
      "audio/red",
      "audio/opus",
      "audio/PCMU",
    ]);
    expect(names(["audio/opus"])).toEqual(["audio/opus"]);
  });
});

describe("createStream guest", () => {
  async function connected() {
    const onTrack = vi.fn();
    const h = harness({ onTrack });
    await h.room(1, [0, 1]);
    const offer = {
      t: "rtc.signal",
      from: 0,
      to: 1,
      sdp: { type: "offer", sdp: "v=0\r\no=- 777 2 IN IP4 127.0.0.1\r\n" },
    };
    await h.receive(offer);
    return { h, onTrack, offer };
  }

  it("asks for an offer and tags its answer with it", async () => {
    const { h } = await connected();
    expect(h.roles).toEqual(["guest"]);
    expect(h.signals()[0]).toEqual({ t: "rtc.signal", to: 0 });
    expect(h.signals()[1]?.sdp?.sdp).toContain("a=x-wma-offer:777\r\n");
  });

  it("keeps a reserve of sound, so late packets leave no hole", async () => {
    const { h } = await connected();
    const receiver = { jitterBufferTarget: null, playoutDelayHint: null };
    h.pcs[0]!.ontrack?.({ track: { kind: "audio" } as MediaStreamTrack, receiver });
    expect(receiver).toEqual({ jitterBufferTarget: 80, playoutDelayHint: 0.08 });
  });

  it("shows the host's picture unbuffered and sends its buttons", async () => {
    const { h, onTrack } = await connected();
    const receiver = { jitterBufferTarget: null, playoutDelayHint: null };
    const track = videoTrack(640, 480);
    h.pcs[0]!.ontrack?.({ track, receiver });
    expect(receiver).toEqual({ jitterBufferTarget: 0, playoutDelayHint: 0 });
    expect(onTrack).toHaveBeenCalledWith(track);
    expect(h.stream.state().status).toBe("playing");

    const channel = new FakeDataChannel("stream-input");
    h.pcs[0]!.emitDataChannel(channel);
    channel.open();
    h.stream.tick(0x10);
    const packet = decodeInput(new Uint8Array(channel.sent.at(-1)!));
    expect(packet.player).toBe(1);
    expect(packet.inputs.at(-1)).toBe(0x10);
  });

  it("asks again when the connection fails or the host returns", async () => {
    const { h, offer } = await connected();
    const asks = () => h.signals().filter((s) => !s.sdp).length;
    h.pcs[0]!.connectionState = "failed";
    h.pcs[0]!.onconnectionstatechange?.();
    expect(asks()).toBe(2);

    await h.room(1, [1]);
    expect(h.stream.state().status).toBe("waiting-for-host");
    await h.room(1, [0, 1]);
    expect(asks()).toBe(3);
    await h.receive(offer);
    expect(h.pcs).toHaveLength(2);
    // The guest never turns into a host while it waits.
    expect(h.roles).toEqual(["guest"]);
  });
});

describe("createStream watchers (T61)", () => {
  const offer = (from: number) => ({
    t: "rtc.signal",
    from,
    to: 4,
    sdp: { type: "offer", sdp: "v=0\r\no=- 777 2 IN IP4 127.0.0.1\r\n" },
  });
  const asks = (h: ReturnType<typeof harness>) =>
    h.signals().filter((s) => !s.sdp).map((s) => s.to);
  const joins = (h: ReturnType<typeof harness>) =>
    h.socket.sent
      .map((m) => JSON.parse(m as string) as { t: string; role?: string })
      .filter((m) => m.t === "room.join")
      .map((m) => m.role);

  it("sends a watcher the picture but takes no buttons from it", async () => {
    const h = harness();
    await h.room(0, [0, 1]);
    const core = recorder();
    h.stream.setCore(core);
    await h.receive({ t: "rtc.signal", from: 4, to: 0 });
    await h.receive({ t: "rtc.signal", from: 5, to: 0 });
    expect(h.signals().map((s) => s.to)).toEqual([1, 4, 5]);
    expect(h.pcs[2]!.senders.video!.track).not.toBeNull();
    h.pcs[1]!.dataChannels[0]!.emitMessage(buttons(0, [0x20]));
    h.stream.tick(0x01);
    expect(core.steps[0]?.inputs).toEqual([0x01, 0, 0, 0]);

    // A player leaving does not cut off the watchers; a watcher's end is noticed.
    await h.room(0, [0]);
    expect(h.pcs.map((pc) => pc.closes)).toEqual([1, 0, 0]);
    h.pcs[1]!.dataChannels[0]!.open();
    h.pcs[1]!.dataChannels[0]!.remoteClose();
    expect(h.pcs.map((pc) => pc.closes)).toEqual([1, 1, 0]);
  });

  it("joins as a viewer and follows the host as it leaves and returns", async () => {
    const h = harness({ watch: true });
    expect(joins(h)).toEqual(["viewer"]);
    await h.room(null, [0, 1]);
    expect(h.roles).toEqual(["watcher"]);
    expect(asks(h)).toEqual([0]);
    await h.receive(offer(0));
    h.pcs[0]!.ontrack?.({ track: videoTrack(640, 480), receiver: {} });
    expect(h.stream.state()).toMatchObject({ role: "watcher", status: "playing", full: false });

    await h.room(null, []);
    expect(h.stream.state().status).toBe("waiting-for-host");
    await h.room(null, [0]);
    expect(asks(h)).toEqual([0, 0]);
  });

  it("watches when the game has no seat left", async () => {
    const h = harness();
    await h.room(2, [0, 1, 2]);
    expect(joins(h)).toEqual(["player", "viewer"]);
    expect(h.roles).toEqual([]);
    await h.room(null, [0, 1]);
    expect(h.stream.state()).toMatchObject({ role: "watcher", full: true });

    const crowded = harness({ seats: 4 });
    await crowded.receive({ t: "error", code: "room_full", message: "full" });
    expect(joins(crowded)).toEqual(["player", "viewer"]);
  });

  it("asks again when no offer arrives", async () => {
    const h = harness();
    await h.room(1, [0, 1]);
    h.stream.tick(0);
    expect(asks(h)).toEqual([0]);
    h.advance(5000);
    h.stream.tick(0);
    expect(asks(h)).toEqual([0, 0]);
    await h.receive(offer(0));
    h.pcs[0]!.ontrack?.({ track: videoTrack(640, 480), receiver: {} });
    h.advance(5000);
    h.stream.tick(0);
    expect(asks(h)).toEqual([0, 0]);
  });
});

describe("createGuestInput", () => {
  const bytes = (sample: number, masks: number[]) => new Uint8Array(buttons(sample, masks));

  it("latches a tap that fits between two game frames", () => {
    const input = createGuestInput(() => 0);
    input.onBytes(bytes(1, [0x10, 0]));
    expect(input.take()).toBe(0x10);
    expect(input.take()).toBe(0);
  });

  it("recovers lost samples and ignores repeated or late ones", () => {
    const input = createGuestInput(() => 0);
    input.onBytes(bytes(0, [0]));
    input.onBytes(bytes(3, [0, 0x10, 0, 0]));
    expect(input.take()).toBe(0x10);
    input.onBytes(bytes(2, [0, 0x10, 0]));
    expect(input.take()).toBe(0);
  });

  it("releases the buttons of a guest that goes silent", () => {
    let time = 0;
    const input = createGuestInput(() => time);
    input.onBytes(bytes(0, [0x10]));
    expect(input.take()).toBe(0x10);
    time = 501;
    expect(input.take()).toBe(0);
  });
});

describe("the captured canvas (T91)", () => {
  function hosted() {
    const release = vi.fn();
    const get = vi.fn(() => videoTrack(640, 480));
    return { release, get, h: harness({ getVideoTrack: get, releaseVideoTrack: release }) };
  }

  it("is let go when the last guest leaves, and captured again for the next one", async () => {
    const { h, release, get } = hosted();
    await h.room(0, [0, 1, 2]);
    h.stream.setCore(recorder());
    await h.room(0, [0, 2]);
    expect(release).not.toHaveBeenCalled(); // one guest still sees it
    await h.room(0, [0]);
    expect(release).toHaveBeenCalledTimes(1);
    const captured = get.mock.calls.length;
    await h.receive({ t: "rtc.signal", from: 1, to: 0 });
    expect(get.mock.calls.length).toBeGreaterThan(captured);
    expect(h.pcs.at(-1)!.senders.video!.track).not.toBeNull();
  });

  it("is let go when a watcher leaves", async () => {
    const { h, release } = hosted();
    await h.room(0, [0]);
    h.stream.setCore(recorder());
    await h.receive({ t: "rtc.signal", from: 100, to: 0 });
    expect(release).not.toHaveBeenCalled();
    h.pcs[0]!.connectionState = "failed";
    h.pcs[0]!.onconnectionstatechange?.();
    expect(release).toHaveBeenCalledTimes(1);
  });
});

describe("PyroWave picture", () => {
  const video = videoTrack(640, 480);
  function fakePicture() {
    const limits: number[] = [];
    return {
      limits,
      encode: (maxBytes: number, done: (packets: Uint8Array[]) => void) => {
        limits.push(maxBytes);
        done([new Uint8Array(8), new Uint8Array(12)]);
      },
      show: vi.fn(),
      delayMs: () => 5,
      stop: vi.fn(),
    };
  }

  it("replaces a guest's video while its picture channel is open", async () => {
    const picture = fakePicture();
    const releaseVideoTrack = vi.fn();
    const h = harness({ picture, getVideoTrack: () => video, releaseVideoTrack });
    await h.room(0, [0, 1]);
    const core = recorder();
    h.stream.setCore(core);
    h.stream.tick(0);
    expect(picture.limits).toHaveLength(0); // nobody asked for it

    const channel = Object.assign(new FakeDataChannel("stream-picture"), { bufferedAmount: 0 });
    channel.open();
    h.pcs[0]!.emitDataChannel(channel);
    expect(h.pcs[0]!.senders.video!.track).toBeNull();
    expect(releaseVideoTrack).toHaveBeenCalledTimes(1);
    h.advance(17);
    h.stream.tick(0);
    expect(channel.sent).toHaveLength(2);

    // A full queue means the network is behind: skip this frame, shrink the next.
    channel.bufferedAmount = 1_000_000;
    h.advance(17);
    h.stream.tick(0);
    expect(channel.sent).toHaveLength(2);
    channel.bufferedAmount = 0;
    h.advance(17);
    h.stream.tick(0);
    expect(channel.sent).toHaveLength(4);
    expect(picture.limits.at(-1)!).toBeLessThan(picture.limits[0]!);

    channel.remoteClose();
    expect(h.pcs[0]!.senders.video!.track).toBe(video);
  });

  it("lets a guest switch, and asks again after a reconnect", async () => {
    const picture = fakePicture();
    const h = harness({ picture });
    await h.room(1, [0, 1]);
    const connect = async (index: number) => {
      await h.receive({
        t: "rtc.signal",
        from: 0,
        to: 1,
        sdp: { type: "offer", sdp: "v=0\r\no=- 7 2 IN IP4 127.0.0.1\r\n" },
      });
      const input = new FakeDataChannel("stream-input");
      h.pcs[index]!.emitDataChannel(input);
      input.open();
      return h.pcs[index]!;
    };
    const first = await connect(0);
    expect(h.stream.state().picture).toBe("video");
    expect(first.dataChannels).toHaveLength(0);

    h.stream.setPicture("pyrowave");
    expect(first.dataChannels.map((c) => c.label)).toEqual(["stream-picture"]);
    const packets = createEncoder(128, 128, "444").encode(new Uint8Array(128 * 128 * 4), 9000);
    for (const packet of packets) first.dataChannels[0]!.emitMessage(packet.slice().buffer);
    expect(picture.show).toHaveBeenCalledOnce();

    const second = await connect(1);
    expect(second.dataChannels.map((c) => c.label)).toEqual(["stream-picture"]);
    h.stream.setPicture("video");
    expect(picture.stop).toHaveBeenCalled();
    expect(second.dataChannels[0]!.readyState).toBe("closed");
  });
});
