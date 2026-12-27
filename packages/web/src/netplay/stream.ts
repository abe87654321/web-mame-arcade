/**
 * Stream play (T56): the Steam Remote Play Together model. One browser, the
 * host, runs the only copy of the game. Guests load no core and no ROM: they
 * send their buttons over a data channel and watch the host's canvas and audio
 * over the same WebRTC connection.
 *
 * Compared with lockstep/rollback nothing can desync, and drivers without save
 * states work. The price is that a guest sees a button press only after a full
 * round trip plus video encode, buffering and decode; the host sees no delay.
 *
 * The room is separate from the netplay room, so the relay is used only for
 * signalling. There is no input log, so stream games never reach the
 * leaderboard.
 */
import { MAX_FRAMES, decodeInput, type RoomState, type RtcSignal } from "@wma/protocol";
import type { Core, FrameInputs } from "../core/types";
import { buildInputPacket } from "./inputs";
import { createPacer, GAME_FRAME_MS, type Pacer } from "./pacer";
import { createPeer, type PeerSignalling, type RtcPeer } from "./peer";
import { createRelayClient } from "./relay-client";
import type { NetplayConfig, PeerConnectionLike, WebSocketFactory } from "./types";

/** Relay room for stream play; never the lockstep room of the same name. */
export function streamRoomId(room: string): string {
  return `${room}~stream`;
}

/** The media members stream play needs beyond the data-channel netplay. */
export interface StreamPeerConnection extends PeerConnectionLike {
  addTransceiver(
    kind: "video" | "audio",
    init: { direction: "sendonly" | "recvonly" },
  ): { sender: StreamSender };
  ontrack:
    | ((event: { track: MediaStreamTrack; receiver: object }) => void)
    | null;
  onconnectionstatechange: (() => void) | null;
}

export interface StreamSender {
  replaceTrack(track: MediaStreamTrack | null): Promise<void>;
  getParameters(): RTCRtpSendParameters;
  setParameters(parameters: RTCRtpSendParameters): Promise<void>;
}

export type StreamRole = "host" | "guest";

export type StreamStatus =
  | "connecting"
  /** Host: running, nobody has joined yet. */
  | "waiting-for-guests"
  /** Guest: no video from the host yet (or it went away). */
  | "waiting-for-host"
  | "playing"
  | "disconnected";

export interface StreamState {
  role: StreamRole | null;
  status: StreamStatus;
  players: { slot: number; name: string; self: boolean; host: boolean }[];
  /** Guest only: live network round trip and video buffer + decode time, ms. */
  delay: { rttMs: number | null; videoMs: number | null } | null;
}

export interface StreamDeps {
  config: Pick<NetplayConfig, "relayUrl" | "token" | "room" | "iceServers">;
  socketFactory: WebSocketFactory;
  createPeerConnection: (config: {
    iceServers: NetplayConfig["iceServers"];
  }) => StreamPeerConnection;
  /** Millisecond clock: paces the host and times out silent guests. */
  now: () => number;
  /** Host: the captured canvas track, once the core draws. */
  getVideoTrack: () => MediaStreamTrack | null;
  /** Host: MAME's audio track; null until the emulator opened its audio. */
  getAudioTrack: () => MediaStreamTrack | null;
  /** Our role is known; the host now boots its core and calls `setCore`. */
  onRole: (role: StreamRole) => void;
  /** Guest: the host's media arrived. */
  onTrack?: (track: MediaStreamTrack) => void;
  onState?: (state: StreamState) => void;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

export interface Stream {
  /** Host: the frozen core to drive. */
  setCore(core: Pick<Core, "step">): void;
  /** One animation tick with this browser's own buttons. */
  tick(localMask: number): void;
  state(): StreamState;
  close(): void;
}

/** Release a guest's buttons when its packets stop, so none stays stuck. */
const GUEST_SILENCE_MS = 500;
/** How often the host looks for late media tracks and a guest reads stats. */
const HOUSEKEEPING_MS = 1000;
/** Enough for sharp 60 fps arcade video; the host uploads this per guest. */
const MAX_VIDEO_BITRATE = 6_000_000;
const MAX_HOST_BACKLOG = 2;
/** SDP line that ties an answer to its offer; parsers ignore unknown ones. */
const OFFER_TAG = "a=x-wma-offer:";

/** The session id of an SDP `o=` line: unique per peer connection. */
function sessionId(sdp: string | undefined): string {
  return /^o=\S+ (\S+)/m.exec(sdp ?? "")?.[1] ?? "";
}

/**
 * One guest's buttons as the host sees them. Every packet repeats the last
 * samples, so a lost packet loses nothing, and a tap shorter than a game frame
 * is latched until the next frame reads it.
 */
export function createGuestInput(now: () => number): {
  onBytes(bytes: Uint8Array): void;
  take(): number;
} {
  let newest = -1;
  let held = 0;
  let latched = 0;
  let heardAt = Number.NEGATIVE_INFINITY;
  return {
    onBytes(bytes) {
      let packet;
      try {
        packet = decodeInput(bytes);
      } catch {
        return;
      }
      heardAt = now();
      packet.inputs.forEach((mask, i) => {
        const sample = packet.firstFrame + i;
        if (sample <= newest) return;
        newest = sample;
        held = mask;
        latched |= mask;
      });
    },
    take() {
      const mask = latched | held;
      latched = 0;
      if (now() - heardAt > GUEST_SILENCE_MS) {
        held = 0;
        return 0;
      }
      return mask;
    },
  };
}

interface GuestLink {
  peer: RtcPeer;
  offerId: string;
  input: ReturnType<typeof createGuestInput>;
  video: StreamSender;
  audio: StreamSender;
  hasVideo: boolean;
  hasAudio: boolean;
  open: boolean;
}

function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

export function createStream(deps: StreamDeps): Stream {
  const { now, log } = deps;
  let role: StreamRole | null = null;
  let self: number | null = null;
  let hostSlot: number | null = null;
  let roster: RoomState["players"] = [];
  let closed = false;
  let disconnected = false;
  let core: Pick<Core, "step"> | null = null;
  let frame = 0;
  let housekeptAt: number | null = null;
  const pacer: Pacer = createPacer({
    frameMs: GAME_FRAME_MS,
    now,
    maxDebt: MAX_HOST_BACKLOG,
  });
  const guests = new Map<number, GuestLink>();
  /** Guest side: the connection to the host. */
  let upstream: { peer: RtcPeer; pc: StreamPeerConnection; live: boolean } | null = null;
  const samples: number[] = [];
  let sampleCount = 0;
  let delay: StreamState["delay"] = null;

  function state(): StreamState {
    let status: StreamStatus;
    if (disconnected) status = "disconnected";
    else if (role === null) status = "connecting";
    else if (role === "host") {
      status = [...guests.values()].some((guest) => guest.open)
        ? "playing"
        : "waiting-for-guests";
    } else status = upstream?.live ? "playing" : "waiting-for-host";
    return {
      role,
      status,
      players: roster.map((player) => ({
        slot: player.slot,
        name: player.name,
        self: player.slot === self,
        host: player.slot === hostSlot,
      })),
      delay,
    };
  }

  function emit(): void {
    if (!closed) deps.onState?.(state());
  }

  function signal(to: number, message: PeerSignalling): void {
    const out: RtcSignal = { t: "rtc.signal", to };
    if (message.sdp) out.sdp = message.sdp as NonNullable<RtcSignal["sdp"]>;
    if (message.candidate) out.candidate = message.candidate;
    client.send(out);
  }

  function ignore(event: string): (error: unknown) => void {
    return (error) => log?.(event, { error: String(error) });
  }

  /** Host: attach media as soon as it exists; audio opens after the boot. */
  function attachMedia(guest: GuestLink): void {
    if (!guest.hasVideo) {
      const track = deps.getVideoTrack();
      if (track) {
        guest.hasVideo = true;
        track.contentHint = "motion";
        void guest.video.replaceTrack(track).catch(ignore("stream-video-error"));
      }
    }
    if (!guest.hasAudio) {
      const track = deps.getAudioTrack();
      if (track) {
        guest.hasAudio = true;
        void guest.audio.replaceTrack(track).catch(ignore("stream-audio-error"));
      }
    }
  }

  function tuneVideo(sender: StreamSender): void {
    const parameters = sender.getParameters();
    for (const encoding of parameters.encodings ?? []) {
      encoding.maxBitrate = MAX_VIDEO_BITRATE;
      encoding.priority = "high";
      encoding.networkPriority = "high";
    }
    // When bandwidth or CPU is short, lose sharpness rather than time.
    parameters.degradationPreference = "maintain-framerate";
    void sender.setParameters(parameters).catch(ignore("stream-tune-error"));
  }

  function dropGuest(slot: number): void {
    const guest = guests.get(slot);
    guests.delete(slot);
    guest?.peer.close();
  }

  /** Host: (re)connect one guest with a fresh offer. */
  function offerTo(slot: number): void {
    dropGuest(slot);
    const pc = deps.createPeerConnection({ iceServers: deps.config.iceServers });
    // No shared stream id: the browser would otherwise hold the picture back to
    // keep it in step with later audio.
    const video = pc.addTransceiver("video", { direction: "sendonly" }).sender;
    const audio = pc.addTransceiver("audio", { direction: "sendonly" }).sender;
    const input = createGuestInput(now);
    const guest: GuestLink = {
      peer: createPeer({
        pc,
        initiator: true,
        label: "stream-input",
        onSignalling: (message) => {
          if (guests.get(slot) !== guest) return;
          if (message.sdp) guest.offerId = sessionId(message.sdp.sdp);
          signal(slot, message);
        },
        onMessage: (data) => {
          const bytes = toBytes(data);
          if (bytes) input.onBytes(bytes);
        },
        onOpen: () => {
          guest.open = true;
          tuneVideo(video);
          emit();
        },
        onClose: () => {
          guest.open = false;
          emit();
        },
      }),
      offerId: "",
      input,
      video,
      audio,
      hasVideo: false,
      hasAudio: false,
      open: false,
    };
    guests.set(slot, guest);
    attachMedia(guest);
    void guest.peer.start().catch(ignore("stream-offer-error"));
  }

  function dropUpstream(): void {
    const old = upstream;
    upstream = null;
    delay = null;
    old?.peer.close();
  }

  /** Guest: accept the host's offer on a new connection. */
  async function answer(from: number, sdp: NonNullable<PeerSignalling["sdp"]>): Promise<void> {
    dropUpstream();
    const pc = deps.createPeerConnection({ iceServers: deps.config.iceServers });
    const offerId = sessionId(sdp.sdp);
    const link = {
      pc,
      live: false,
      peer: createPeer({
        pc,
        initiator: false,
        onSignalling: (message) => {
          if (upstream !== link) return;
          if (message.sdp) {
            signal(from, {
              sdp: {
                type: message.sdp.type,
                sdp: `${message.sdp.sdp ?? ""}${OFFER_TAG}${offerId}\r\n`,
              },
            });
          } else signal(from, message);
        },
        onClose: () => {
          if (upstream !== link) return;
          link.live = false;
          emit();
        },
      }),
    };
    upstream = link;
    pc.ontrack = (event) => {
      if (upstream !== link) return;
      // Show frames as they arrive: a smoothing buffer is pure button delay.
      const receiver = event.receiver as {
        jitterBufferTarget?: number | null;
        playoutDelayHint?: number;
      };
      if ("jitterBufferTarget" in receiver) receiver.jitterBufferTarget = 0;
      if ("playoutDelayHint" in receiver) receiver.playoutDelayHint = 0;
      link.live = true;
      deps.onTrack?.(event.track);
      emit();
    };
    pc.onconnectionstatechange = () => {
      if (upstream !== link || pc.connectionState !== "failed") return;
      link.live = false;
      emit();
      signal(from, {}); // ask the host for a fresh offer
    };
    await link.peer.acceptRemote(sdp);
  }

  function onRoomState(message: RoomState): void {
    if (message.self === null) return;
    const known = new Set(roster.map((player) => player.slot));
    roster = message.players;
    self = message.self;
    const present = new Set(roster.map((player) => player.slot));
    if (role === null) {
      hostSlot = Math.min(...present);
      role = hostSlot === self ? "host" : "guest";
      deps.onRole(role);
      // A returning host finds its guests already seated; a guest asks for an
      // offer itself, which also covers a reload that never left the roster.
      if (role === "host") {
        for (const slot of present) if (slot !== self) offerTo(slot);
      } else signal(hostSlot, {});
    } else if (role === "host") {
      for (const slot of [...guests.keys()]) if (!present.has(slot)) dropGuest(slot);
    } else if (hostSlot !== null) {
      if (!present.has(hostSlot)) dropUpstream();
      else if (!known.has(hostSlot)) signal(hostSlot, {});
    }
    emit();
  }

  async function onSignal(message: RtcSignal): Promise<void> {
    const { from, sdp, candidate } = message;
    if (from === undefined || role === null) return;
    if (role === "guest") {
      if (from !== hostSlot) return;
      if (sdp?.type === "offer") await answer(from, sdp);
      if (candidate) await upstream?.peer.acceptCandidate(candidate);
      return;
    }
    if (!sdp && !candidate) {
      offerTo(from);
      return;
    }
    const guest = guests.get(from);
    if (!guest) return;
    if (sdp) {
      // An answer to an offer we have since replaced must not reach the new
      // connection: its keys belong to the old one.
      if (sdp.type !== "answer" || !sdp.sdp?.includes(OFFER_TAG + guest.offerId)) return;
      await guest.peer.acceptRemote(sdp);
    }
    if (candidate) await guest.peer.acceptCandidate(candidate);
  }

  const client = createRelayClient({
    url: deps.config.relayUrl,
    join: {
      room: streamRoomId(deps.config.room),
      role: "player",
      token: deps.config.token,
    },
    socketFactory: deps.socketFactory,
    onMessage: (message) => {
      if (closed) return;
      if (message.t === "room.state") onRoomState(message);
      else if (message.t === "rtc.signal") {
        onSignal(message).catch(ignore("stream-signal-error"));
      } else if (message.t === "error") {
        log?.("stream-relay-error", { code: message.code });
      }
    },
    onClose: () => {
      if (closed) return;
      // Media is peer-to-peer: a running game survives the relay going away.
      if (state().status !== "playing") disconnected = true;
      emit();
    },
  });

  async function readDelay(): Promise<void> {
    const link = upstream;
    if (!link?.live || !link.pc.getStats) return;
    const rttMs = await link.peer.rttMs();
    let videoMs: number | null = null;
    (await link.pc.getStats()).forEach((report) => {
      const stat = report as Record<string, number | string | undefined>;
      if (stat.type !== "inbound-rtp" || stat.kind !== "video") return;
      const shown = Number(stat.jitterBufferEmittedCount ?? 0);
      const decoded = Number(stat.framesDecoded ?? 0);
      if (shown === 0 || decoded === 0) return;
      videoMs =
        1000 *
        (Number(stat.jitterBufferDelay ?? 0) / shown +
          Number(stat.totalDecodeTime ?? 0) / decoded);
    });
    if (upstream !== link) return;
    delay = { rttMs, videoMs };
    emit();
  }

  function housekeep(): void {
    const at = now();
    if (housekeptAt !== null && at - housekeptAt < HOUSEKEEPING_MS) return;
    housekeptAt = at;
    if (role === "host") for (const guest of guests.values()) attachMedia(guest);
    else void readDelay().catch(ignore("stream-stats-error"));
  }

  function hostTick(localMask: number): void {
    if (!core) return;
    const due = pacer.due();
    const startedAt = now();
    for (let done = 0; done < due; done++) {
      // A slow machine must not double its work per tick to chase the clock.
      if (done > 0 && now() - startedAt > GAME_FRAME_MS / 2) break;
      const inputs: [number, number, number, number] = [0, 0, 0, 0];
      if (self !== null) inputs[self] = localMask & 0xffff;
      for (const [slot, guest] of guests) inputs[slot] = guest.input.take();
      core.step(frame, inputs as FrameInputs);
      frame += 1;
      pacer.consume(1);
    }
  }

  function guestTick(localMask: number): void {
    if (self === null) return;
    samples.push(localMask & 0xffff);
    if (samples.length > MAX_FRAMES) samples.shift();
    sampleCount += 1;
    if (!upstream) return;
    const packet = buildInputPacket({
      player: self,
      ackFrame: 0,
      frames: samples,
      endFrame: sampleCount - 1,
    });
    upstream.peer.send(packet.buffer as ArrayBuffer);
  }

  return {
    setCore(next) {
      core = next;
      pacer.reset();
      for (const guest of guests.values()) attachMedia(guest);
    },
    tick(localMask) {
      if (closed) return;
      if (role === "host") hostTick(localMask);
      else if (role === "guest") guestTick(localMask);
      housekeep();
    },
    state,
    close() {
      closed = true;
      for (const slot of [...guests.keys()]) dropGuest(slot);
      dropUpstream();
      client.close();
    },
  };
}
