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
 * A guest picks how the picture travels. Ordinary WebRTC video needs little
 * bandwidth. PyroWave (`pyrowave.ts`) sends every frame whole over a second data
 * channel: far more bandwidth, but no video pipeline to wait for. The guest
 * opening that channel is the request; closing it returns to video.
 *
 * A watcher gets the same picture without a seat (T61). It joins the relay room as
 * a viewer, so any number can watch, and whoever finds no free seat watches too.
 *
 * The room is separate from the netplay room, so the relay is used only for
 * signalling. There is no input log, so stream games never reach the
 * leaderboard.
 */
import {
  MAX_FRAMES,
  PLAYER_SLOTS,
  decodeInput,
  streamRoomId,
  type RoomState,
  type RtcSignal,
} from "@wma/protocol";
import type { Core, FrameInputs } from "../core/types";
import { createEncoderChoice, type EncoderChoice } from "./encoder-choice";
import { buildInputPacket } from "./inputs";
import { createPacer, GAME_FRAME_MS, type Pacer } from "./pacer";
import { createPeer, UNRELIABLE_CHANNEL, type PeerSignalling, type RtcPeer } from "./peer";
import { createAssembler, type EncodedFrame } from "./pyrowave";
import { createRelayClient } from "./relay-client";
import type {
  DataChannelLike,
  NetplayConfig,
  PeerConnectionLike,
  WebSocketFactory,
} from "./types";

/** The media members stream play needs beyond the data-channel netplay. */
export interface StreamPeerConnection extends PeerConnectionLike {
  addTransceiver(
    kind: "video" | "audio",
    init: { direction: "sendonly" | "recvonly" },
  ): {
    sender: StreamSender;
    setCodecPreferences?(codecs: RTCRtpCodec[]): void;
  };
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

/** How a guest receives the picture; sound always uses WebRTC audio. */
export type PictureMode = "video" | "pyrowave";

/** The PyroWave codec and canvas access; `picture.ts` in the browser. */
export interface StreamPicture {
  /** Host: encode the canvas as just drawn. Skipped while the last one runs. */
  encode(maxBytes: number, done: (packets: Uint8Array[]) => void): void;
  /** Guest: decode and paint a frame. */
  show(frame: EncodedFrame): void;
  /** Guest: time from a frame's arrival until it was painted, ms. */
  delayMs(): number | null;
  /** Stop the codec and remove the painted picture. */
  stop(): void;
}

export type StreamRole = "host" | "guest" | "watcher";

export type StreamStatus =
  | "connecting"
  /** Host: running, nobody has joined yet. */
  | "waiting-for-guests"
  /** Guest or watcher: no video from the host yet (or it went away). */
  | "waiting-for-host"
  | "playing"
  | "disconnected";

export interface StreamState {
  role: StreamRole | null;
  status: StreamStatus;
  players: { slot: number; name: string; self: boolean; host: boolean }[];
  /** Watching because no seat was free. */
  full: boolean;
  /** Not for the host: how the picture arrives; null when it cannot be switched. */
  picture: PictureMode | null;
  /** Not for the host: live network round trip and video buffer + decode time, ms. */
  delay: { rttMs: number | null; videoMs: number | null } | null;
}

export interface StreamDeps {
  config: Pick<NetplayConfig, "relayUrl" | "token" | "room" | "iceServers">;
  /** Only watch; otherwise take a seat if the game has one left. */
  watch: boolean;
  /** Players the game supports; the relay seats up to four. */
  seats: number;
  socketFactory: WebSocketFactory;
  createPeerConnection: (config: {
    iceServers: NetplayConfig["iceServers"];
  }) => StreamPeerConnection;
  /** Millisecond clock: paces the host and times out silent guests. */
  now: () => number;
  /** Host: the captured canvas track, once the core draws. */
  getVideoTrack: () => MediaStreamTrack | null;
  /**
   * Host: nobody needs that track now. A captured canvas is copied for every frame
   * drawn, also when nobody gets the copy, and that slows a phone's game down (T91).
   */
  releaseVideoTrack?: () => void;
  /** Host: MAME's audio track; null until the emulator opened its audio. */
  getAudioTrack: () => MediaStreamTrack | null;
  /** Host: the sound codecs this browser can send, in its own order. */
  audioCodecs?: () => RTCRtpCodec[];
  /** Enables PyroWave; without it the picture is always WebRTC video. */
  picture?: StreamPicture;
  /** Our role is known; the host now boots its core and calls `setCore`. */
  onRole: (role: StreamRole) => void;
  /** Guest: the host's media arrived. */
  onTrack?: (track: MediaStreamTrack) => void;
  onState?: (state: StreamState) => void;
  /** Messages between a guest and the host besides its buttons, e.g. its fingers (T83). */
  messages?: {
    /** This page, as a guest, wants to exchange them; they are open now. */
    onOpen?: () => void;
    /** `from` is the sender's slot; the content is whatever the other page sent. */
    onMessage: (from: number, data: unknown) => void;
    /** Host: that guest is gone, or connects again. */
    onClose?: (from: number) => void;
  };
  /** Host: the final buttons of a player for `frame`; `held` are its own. */
  buttons?: (slot: number, frame: number, held: number) => number;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

export interface Stream {
  /** Host: the frozen core to drive. */
  setCore(core: Pick<Core, "step">): void;
  /** One animation tick with this browser's own buttons. */
  tick(localMask: number): void;
  /** Guest: choose how the picture travels; survives reconnects. */
  setPicture(mode: PictureMode): void;
  /** Send a message to a guest, or as a guest to the host; lost when not connected. */
  message(data: unknown, to?: number): void;
  state(): StreamState;
  close(): void;
}

/** Release a guest's buttons when its packets stop, so none stays stuck. */
const GUEST_SILENCE_MS = 500;
/** How often the host looks for late media tracks and a guest reads stats. */
const HOUSEKEEPING_MS = 1000;
/** How long to wait for the host's offer before asking again. */
const ASK_AGAIN_MS = 5000;
/** Enough for sharp 60 fps arcade video; the host uploads this per guest. */
const MAX_VIDEO_BITRATE = 6_000_000;
/**
 * Shorter side of the picture sent as video, in pixels: about twice what arcade
 * games draw. The host's canvas is as large as its window, and the extra pixels
 * show nothing more while every guest and watcher costs the host an encode.
 */
export const VIDEO_SHORT_SIDE = 480;
/**
 * Sound a guest keeps in reserve, ms. Packets that arrive later than this leave
 * a hole, and a hole in music is heard far more than this delay is.
 */
const AUDIO_RESERVE_MS = 80;
/** Opus stereo music; browsers otherwise send mono speech at 32 kbit/s. */
const AUDIO_BITRATE = 128_000;
const MAX_HOST_BACKLOG = 2;
const PICTURE_CHANNEL = "stream-picture";
/** Reliable and in order, unlike the buttons: a lost lift would leave a finger down. */
const MESSAGE_CHANNEL = "stream-messages";
/** Ours are far shorter; anything longer is not from this page. */
const MAX_MESSAGE = 2000;
/** PyroWave frame size limits at 60 fps: about 20 Mbit/s down to 3. */
const MAX_PICTURE_BYTES = 42_000;
const MIN_PICTURE_BYTES = 6_000;
/** SDP line that ties an answer to its offer; parsers ignore unknown ones. */
const OFFER_TAG = "a=x-wma-offer:";

/** The session id of an SDP `o=` line: unique per peer connection. */
function sessionId(sdp: string | undefined): string {
  return /^o=\S+ (\S+)/m.exec(sdp ?? "")?.[1] ?? "";
}

/** Ask the host for music rather than speech, through the Opus settings of an SDP. */
export function askForMusic(sdp: string): string {
  const opus = /^a=rtpmap:(\d+) opus\/48000/im.exec(sdp)?.[1];
  if (!opus) return sdp;
  const wanted = `stereo=1;sprop-stereo=1;maxaveragebitrate=${AUDIO_BITRATE};useinbandfec=1`;
  const names = /^(stereo|sprop-stereo|maxaveragebitrate|useinbandfec)=/;
  return sdp.replace(new RegExp(`^(a=fmtp:${opus} )(.*?)(\r?)$`, "m"), (_, head, old, end) => {
    const kept = String(old).split(";").filter((part) => !names.test(part.trim()));
    return `${head}${[...kept, wanted].join(";")}${end}`;
  });
}

/** Send each piece of sound twice (RED), where possible, so a lost packet is not heard. */
export function repeatSound(codecs: RTCRtpCodec[]): RTCRtpCodec[] {
  const isRed = (codec: RTCRtpCodec): boolean => codec.mimeType.toLowerCase() === "audio/red";
  return [...codecs.filter(isRed), ...codecs.filter((codec) => !isRed(codec))];
}

/**
 * One guest's buttons as the host sees them. Every packet repeats the last
 * samples, so a lost packet loses nothing, and a tap shorter than a game frame
 * is latched until the next frame reads it.
 */
export function createGuestInput(now: () => number): {
  onBytes(bytes: Uint8Array): void;
  take(): number;
  /** No packet has come for a while, e.g. because the guest's page is hidden. */
  silent(): boolean;
} {
  let newest = -1;
  let held = 0;
  let latched = 0;
  let heardAt = Number.NEGATIVE_INFINITY;
  const silent = (): boolean => now() - heardAt > GUEST_SILENCE_MS;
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
      if (silent()) {
        held = 0;
        return 0;
      }
      return mask;
    },
    silent,
  };
}

/** The negotiated codec of a type; H.264 split over packets, as all browsers do. */
function findCodec(codecs: RTCRtpCodec[], mimeType: string): RTCRtpCodec | undefined {
  const matches = codecs.filter((codec) => codec.mimeType.toLowerCase() === mimeType.toLowerCase());
  return (
    matches.find((codec) => codec.sdpFmtpLine?.includes("packetization-mode=1")) ?? matches[0]
  );
}

interface GuestLink {
  peer: RtcPeer;
  offerId: string;
  input: ReturnType<typeof createGuestInput>;
  video: StreamSender;
  audio: StreamSender;
  /** The video track being sent, unless this guest gets PyroWave. */
  videoTrack: MediaStreamTrack | null;
  hasAudio: boolean;
  open: boolean;
  encoder: EncoderChoice;
  /** The video settings last asked for; null while nothing was set yet. */
  tuned: string | null;
  tuning: boolean;
  /** Open while this guest wants PyroWave instead of video. */
  pictures: DataChannelLike | null;
  /** Open while this guest wants to exchange messages. */
  messages: DataChannelLike | null;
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
  let full = false;
  let askedAt = 0;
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
  let upstream: {
    peer: RtcPeer;
    pc: StreamPeerConnection;
    live: boolean;
    pictures: DataChannelLike | null;
    messages: DataChannelLike | null;
  } | null = null;
  let wanted: PictureMode = "video";
  let pictureBytes = MAX_PICTURE_BYTES;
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
      full,
      picture: role !== null && role !== "host" && deps.picture ? wanted : null,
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

  /** Guest: ask the host for a fresh offer. */
  function ask(): void {
    if (hostSlot === null) return;
    askedAt = now();
    signal(hostSlot, {});
  }

  /** No seat is left: join the relay room again, only to watch. */
  function joinAsWatcher(): void {
    full = true;
    client.send({
      t: "room.join",
      room: streamRoomId(deps.config.room),
      role: "viewer",
      token: deps.config.token,
    });
  }

  /** Host: attach media as soon as it exists; audio opens after the boot. */
  function attachMedia(guest: GuestLink): void {
    if (!guest.videoTrack && !guest.pictures) {
      const track = deps.getVideoTrack();
      if (track) {
        guest.videoTrack = track;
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

  /**
   * Host: bring a guest's video settings up to date: the picture's size follows
   * the window, and the codec follows the timing in `encoder-choice.ts`.
   */
  async function tuneVideo(guest: GuestLink): Promise<void> {
    if (!guest.open || !guest.videoTrack || guest.tuning) return;
    const { width = 0, height = 0 } = guest.videoTrack.getSettings();
    const scale = Math.max(1, Math.min(width, height) / VIDEO_SHORT_SIDE);
    const mimeType = guest.encoder.codec();
    const wantedSettings = `${scale} ${mimeType}`;
    if (guest.tuned === wantedSettings) return;
    const parameters = guest.video.getParameters();
    const codec = mimeType && findCodec(parameters.codecs ?? [], mimeType);
    if (mimeType && !codec) {
      guest.encoder.giveUp();
      return tuneVideo(guest);
    }
    // TypeScript's DOM types do not know `codec` yet.
    const encodings: (RTCRtpEncodingParameters & { codec?: RTCRtpCodec })[] =
      parameters.encodings ?? [];
    for (const encoding of encodings) {
      encoding.maxBitrate = MAX_VIDEO_BITRATE;
      encoding.priority = "high";
      encoding.networkPriority = "high";
      encoding.scaleResolutionDownBy = scale;
      if (codec) encoding.codec = codec;
      else delete encoding.codec;
    }
    // When bandwidth or CPU is short, lose sharpness rather than time.
    parameters.degradationPreference = "maintain-framerate";
    guest.tuning = true;
    guest.tuned = wantedSettings;
    try {
      await guest.video.setParameters(parameters);
    } catch (error) {
      ignore("stream-tune-error")(error);
      if (codec) guest.encoder.giveUp();
    } finally {
      guest.tuning = false;
    }
  }

  /** Host: time a guest's encoder until its codec is decided. */
  async function timeEncoder(guest: GuestLink): Promise<void> {
    const { pc } = guest.peer;
    if (!guest.open || !guest.videoTrack || !guest.encoder.deciding() || !pc.getStats) return;
    const report = await pc.getStats();
    const codecs = new Map<unknown, string>();
    let sent: Record<string, number | string | undefined> | null = null;
    report.forEach((entry) => {
      const stat = entry as Record<string, number | string | undefined>;
      if (stat.type === "codec") codecs.set(stat.id, String(stat.mimeType));
      if (stat.type === "outbound-rtp" && stat.kind === "video") sent = stat;
    });
    if (!sent) return;
    const { codecId, framesEncoded, totalEncodeTime } = sent as Record<string, number | string>;
    guest.encoder.sample({
      mimeType: codecs.get(codecId) ?? null,
      frames: Number(framesEncoded ?? 0),
      seconds: Number(totalEncodeTime ?? 0),
    });
    if (!guest.encoder.deciding()) {
      log?.("stream-codec", { codec: guest.encoder.codec() ?? codecs.get(codecId) });
    }
  }

  /** Host: a guest opened its PyroWave channel. */
  function sendPictures(guest: GuestLink, channel: DataChannelLike): void {
    if (channel.label !== PICTURE_CHANNEL || !deps.picture) return;
    guest.pictures = channel;
    guest.videoTrack = null;
    void guest.video.replaceTrack(null).catch(ignore("stream-video-error"));
    releaseVideo();
    channel.onclose = () => {
      if (guest.pictures !== channel) return;
      guest.pictures = null;
      attachMedia(guest);
    };
  }

  /** Host: send the frame just drawn to every guest on PyroWave. */
  function broadcastPicture(): void {
    if (!deps.picture || ![...guests.values()].some((guest) => guest.pictures)) return;
    deps.picture.encode(pictureBytes, (packets) => {
      let congested = false;
      for (const { pictures } of guests.values()) {
        if (pictures?.readyState !== "open") continue;
        // An unsent frame is still queued: another behind it only adds delay.
        if ((pictures.bufferedAmount ?? 0) > pictureBytes / 2) {
          congested = true;
          continue;
        }
        try {
          for (const packet of packets) pictures.send(packet as unknown as ArrayBuffer);
        } catch (error) {
          congested = true;
          ignore("stream-picture-error")(error);
        }
      }
      pictureBytes = congested
        ? Math.max(MIN_PICTURE_BYTES, pictureBytes * 0.85)
        : Math.min(MAX_PICTURE_BYTES, pictureBytes * 1.01);
    });
  }

  /** Guest: match the PyroWave channel to the chosen mode. */
  function applyPicture(): void {
    const link = upstream;
    if (!link || !deps.picture) return;
    if (wanted === "video") {
      link.pictures?.close();
      link.pictures = null;
      deps.picture.stop();
      return;
    }
    if (link.pictures || link.peer.channel()?.readyState !== "open") return;
    const channel = link.pc.createDataChannel(PICTURE_CHANNEL, UNRELIABLE_CHANNEL);
    const assembler = createAssembler();
    link.pictures = channel;
    channel.binaryType = "arraybuffer";
    channel.onmessage = (event) => {
      if (upstream !== link || link.pictures !== channel) return;
      const bytes = toBytes(event.data);
      const frame = bytes && assembler.push(bytes);
      if (frame) deps.picture?.show(frame);
    };
  }

  function listen(channel: DataChannelLike, from: number, current: () => boolean): void {
    channel.onmessage = ({ data }) => {
      if (closed || !current() || typeof data !== "string" || data.length > MAX_MESSAGE) return;
      let message: unknown;
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }
      deps.messages?.onMessage(from, message);
    };
  }

  /** Guest: open the channel for messages, if this page wants one. */
  function openMessages(): void {
    const link = upstream;
    const host = hostSlot;
    if (!link || link.messages || role !== "guest" || host === null || !deps.messages?.onOpen) {
      return;
    }
    const channel = link.pc.createDataChannel(MESSAGE_CHANNEL);
    link.messages = channel;
    const current = (): boolean => upstream === link;
    listen(channel, host, current);
    const opened = (): void => {
      if (!closed && current()) deps.messages?.onOpen?.();
    };
    channel.onopen = opened;
    if (channel.readyState === "open") opened();
  }

  /** Host: a guest opened a channel of its own. */
  function acceptChannel(slot: number, guest: GuestLink, channel: DataChannelLike): void {
    if (channel.label !== MESSAGE_CHANNEL) {
      sendPictures(guest, channel);
      return;
    }
    // Watchers do not play.
    if (slot >= PLAYER_SLOTS || !deps.messages) return;
    guest.messages = channel;
    listen(channel, slot, () => guests.get(slot) === guest);
  }

  /** Host: stop capturing the canvas once no guest is sent its video. */
  function releaseVideo(): void {
    if (![...guests.values()].some((guest) => guest.videoTrack)) deps.releaseVideoTrack?.();
  }

  function dropGuest(slot: number): void {
    const guest = guests.get(slot);
    guests.delete(slot);
    if (guest?.messages) deps.messages?.onClose?.(slot);
    guest?.peer.close();
    if (guest?.videoTrack) releaseVideo();
  }

  /** Host: (re)connect one guest with a fresh offer. */
  function offerTo(slot: number): void {
    dropGuest(slot);
    const pc = deps.createPeerConnection({ iceServers: deps.config.iceServers });
    // No shared stream id: the browser would otherwise hold the picture back to
    // keep it in step with later audio.
    const video = pc.addTransceiver("video", { direction: "sendonly" }).sender;
    const sound = pc.addTransceiver("audio", { direction: "sendonly" });
    const audio = sound.sender;
    const codecs = repeatSound(deps.audioCodecs?.() ?? []);
    if (codecs.length > 0) {
      try {
        sound.setCodecPreferences?.(codecs);
      } catch (error) {
        ignore("stream-audio-error")(error);
      }
    }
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
          void tuneVideo(guest);
          emit();
        },
        onClose: () => {
          guest.open = false;
          dropWatcher();
          emit();
        },
      }),
      offerId: "",
      input,
      video,
      audio,
      videoTrack: null,
      hasAudio: false,
      open: false,
      encoder: createEncoderChoice(),
      tuned: null,
      tuning: false,
      pictures: null,
      messages: null,
    };
    // The room list tells when a player leaves; a watcher is not on it.
    const dropWatcher = (): void => {
      if (slot >= PLAYER_SLOTS && guests.get(slot) === guest) dropGuest(slot);
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed") dropWatcher();
    };
    // The input channel is ours; a guest opens the others.
    pc.ondatachannel = (event) => acceptChannel(slot, guest, event.channel);
    guests.set(slot, guest);
    attachMedia(guest);
    void guest.peer.start().catch(ignore("stream-offer-error"));
  }

  function dropUpstream(): void {
    const old = upstream;
    upstream = null;
    delay = null;
    if (old?.pictures) deps.picture?.stop();
    old?.peer.close();
  }

  /** Guest: accept the host's offer on a new connection. */
  async function answer(from: number, sdp: NonNullable<PeerSignalling["sdp"]>): Promise<void> {
    dropUpstream();
    const pc = deps.createPeerConnection({ iceServers: deps.config.iceServers });
    const offerId = sessionId(sdp.sdp);
    const link: NonNullable<typeof upstream> = {
      pc,
      live: false,
      pictures: null,
      messages: null,
      peer: createPeer({
        pc,
        initiator: false,
        tuneAnswer: askForMusic,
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
        onOpen: () => {
          if (upstream !== link) return;
          applyPicture();
          openMessages();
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
      // Sound does need one, or every late packet is a hole in the music.
      const reserveMs = event.track.kind === "audio" ? AUDIO_RESERVE_MS : 0;
      const receiver = event.receiver as {
        jitterBufferTarget?: number | null;
        playoutDelayHint?: number;
      };
      if ("jitterBufferTarget" in receiver) receiver.jitterBufferTarget = reserveMs;
      if ("playoutDelayHint" in receiver) receiver.playoutDelayHint = reserveMs / 1000;
      link.live = true;
      deps.onTrack?.(event.track);
      emit();
    };
    pc.onconnectionstatechange = () => {
      if (upstream !== link || pc.connectionState !== "failed") return;
      link.live = false;
      emit();
      ask();
    };
    await link.peer.acceptRemote(sdp);
  }

  function onRoomState(message: RoomState): void {
    if (message.self === null) {
      watchRoom(message);
      return;
    }
    if (role === null && message.self >= deps.seats) {
      joinAsWatcher();
      return;
    }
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
      } else ask();
    } else if (role === "host") {
      for (const slot of [...guests.keys()]) {
        if (slot < PLAYER_SLOTS && !present.has(slot)) dropGuest(slot);
      }
    } else if (hostSlot !== null) {
      if (!present.has(hostSlot)) dropUpstream();
      else if (!known.has(hostSlot)) ask();
    }
    emit();
  }

  /** Watcher: follow the host, which is always the lowest seated player. */
  function watchRoom(message: RoomState): void {
    roster = message.players;
    if (role === null) {
      role = "watcher";
      deps.onRole(role);
    }
    const host = roster.length > 0 ? Math.min(...roster.map((player) => player.slot)) : null;
    if (host !== hostSlot) {
      dropUpstream();
      hostSlot = host;
      ask();
    }
    emit();
  }

  async function onSignal(message: RtcSignal): Promise<void> {
    const { from, sdp, candidate } = message;
    if (from === undefined || role === null) return;
    if (role !== "host") {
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
      role: deps.watch ? "viewer" : "player",
      token: deps.config.token,
    },
    socketFactory: deps.socketFactory,
    onMessage: (message) => {
      if (closed) return;
      if (message.t === "room.state") onRoomState(message);
      else if (message.t === "rtc.signal") {
        onSignal(message).catch(ignore("stream-signal-error"));
      } else if (message.t === "error") {
        if (message.code === "room_full" && role === null) joinAsWatcher();
        else log?.("stream-relay-error", { code: message.code });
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
    let videoMs = link.pictures ? (deps.picture?.delayMs() ?? null) : null;
    if (!link.pictures) (await link.pc.getStats()).forEach((report) => {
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
    if (role === "host") {
      for (const guest of guests.values()) {
        attachMedia(guest);
        timeEncoder(guest)
          .then(() => tuneVideo(guest))
          .catch(ignore("stream-encoder-error"));
      }
    } else {
      // The request or the offer can get lost while either side reconnects.
      const waiting = hostSlot !== null && !upstream?.live;
      if (waiting && roster.some(({ slot }) => slot === hostSlot) && at - askedAt >= ASK_AGAIN_MS) {
        ask();
      }
      void readDelay().catch(ignore("stream-stats-error"));
    }
  }

  function hostTick(localMask: number): void {
    if (!core) return;
    const due = pacer.due();
    const startedAt = now();
    const before = frame;
    for (let done = 0; done < due; done++) {
      // A slow machine must not double its work per tick to chase the clock.
      if (done > 0 && now() - startedAt > GAME_FRAME_MS / 2) break;
      const inputs: [number, number, number, number] = [0, 0, 0, 0];
      const { buttons = (_slot, _frame, held) => held } = deps;
      if (self !== null) inputs[self] = buttons(self, frame, localMask & 0xffff);
      for (const [slot, guest] of guests) {
        if (slot >= PLAYER_SLOTS) continue;
        const held = guest.input.take();
        // Nobody pays, steers or fires for a guest whose page is away.
        inputs[slot] = guest.input.silent() ? held : buttons(slot, frame, held);
      }
      core.step(frame, inputs as FrameInputs);
      frame += 1;
      pacer.consume(1);
    }
    if (frame !== before) broadcastPicture();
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
    setPicture(mode) {
      if (role === null || role === "host" || !deps.picture || mode === wanted) return;
      wanted = mode;
      delay = null;
      applyPicture();
      emit();
    },
    message(data, to) {
      const channel = role === "host" ? guests.get(to ?? -1)?.messages : upstream?.messages;
      if (channel?.readyState !== "open") return;
      try {
        channel.send(JSON.stringify(data));
      } catch (error) {
        ignore("stream-message-error")(error);
      }
    },
    state,
    close() {
      closed = true;
      deps.picture?.stop();
      for (const slot of [...guests.keys()]) dropGuest(slot);
      dropUpstream();
      client.close();
    },
  };
}
