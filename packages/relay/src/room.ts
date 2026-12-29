/**
 * In-memory rooms and WebRTC signalling routing, transport-agnostic so the
 * socket binding (server.ts) and the relay dispatcher (relay.ts) can stay
 * thin. Semantics: docs/03-netplay-protocol.md, docs/contracts/ws-messages.md.
 */
import {
  PLAYER_SLOTS,
  decodeInput,
  encodeInput,
  streamRoomName,
  type GameEnd,
  type GameSet,
  type GameStart,
  type HashMessage,
  type InputLog,
  type InputPacket,
  type PlayerPause,
  type PlayerReady,
  type RoomState,
  type RtcSignal,
  type ScoreLive,
  type ViewerSnapshot,
  type ViewerState,
  type ViewerStats,
} from "@wma/protocol";
import { InputLogRecorder } from "./input-log.ts";
import type { TokenVerifier } from "./token.ts";

export type Role = "player" | "viewer";

/** Room lifecycle: `waiting` pre-game, `playing` after the host's game.start. */
export type RoomStatus = "waiting" | "playing" | "ended";

export interface RoomMember {
  connectionId: string;
  sub: string;
  name: string;
  role: Role;
  /** Player slot 0-3, or null for viewers. */
  slot: number | null;
  /** Address for `rtc.signal`: the slot, or a viewer's own number above them. */
  peer: number;
  /** Lobby ready flag; false until the player toggles it (T27). */
  ready: boolean;
}

export interface JoinRequest {
  room: string;
  role: Role;
  token: string;
}

/** Room rule violation; `code` maps to the relay `error` message code. */
export class RelayError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "RelayError";
    this.code = code;
  }
}

/** The match identity a host sets with `game.set` (T30, docs/contracts). */
export interface RoomGame {
  driver: string;
  coreHash: string;
  mameCommit: string;
  romHash: string;
  dips: Record<string, string | number>;
}

/** A member's LiveKit publish/subscribe grant (T41); relay.ts mints the token. */
export interface LivekitGrant {
  connectionId: string;
  /** The member's join-token `sub`; unique within the room. */
  identity: string;
  name: string;
  /** True for the host (publishes A/V), false for a subscribe-only viewer. */
  canPublish: boolean;
}

interface Room {
  id: string;
  members: Map<string, RoomMember>;
  /** Number for the next viewer; never reused, so late signals reach nobody. */
  nextViewer: number;
  status: RoomStatus;
  start: { startFrame: number; inputDelay: number } | null;
  /** Host-set game identity, or null until `game.set` (T30). */
  game: RoomGame | null;
  /** Open input log for the current match, or null (T30). */
  log: InputLogRecorder | null;
  /** Latest host live-join snapshot: the viewer's start point (T31). */
  snapshot: { frame: number; blobUrl: string } | null;
  /** Viewers that get their `viewer.state` once the host sent a snapshot (T74). */
  waiting: Set<string>;
  /** The host that was asked for that snapshot, or null. */
  askedHost: string | null;
  /** Whether the host is sharing A/V via LiveKit (T41). */
  video: boolean;
  /** Frame the hash comparison is currently on (T25), or -1 before any hash. */
  hashFrame: number;
  /** This frame's crc32 per player slot; reset whenever a newer frame arrives. */
  hashes: Map<number, number>;
  /** Seated player slots that have requested a collaborative pause (T29). */
  paused: Set<number>;
  /** Latest live score per seated slot, for the input log's end.scores (T32). */
  scores: Map<number, number>;
  /**
   * Epoch ms the current match started (game.start), or null before one. This
   * is match metadata only (T34) and never reaches the emulation path.
   */
  startedAt: number | null;
  /**
   * Seated roster (with user ids) captured at game.start, or null before one
   * (T34). Captured at start so a mid-match join/leave cannot make the verifier's
   * `match_players` diverge from the input log's `start.players`.
   */
  roster: RosterPlayer[] | null;
}

/** A match that ended, with its log (T30). */
export interface FinishedMatch {
  roomId: string;
  log: InputLog;
  roster: RosterPlayer[];
  startedAt: number;
  endedAt: number;
}

/** Outcome of a `hash` message; `mismatch` triggers a `desync` broadcast. */
export interface HashResult {
  roomId: string;
  slot: number;
  frame: number;
  mismatch: boolean;
}

/** A seated player that left a `playing` room (T57). */
export interface Departure {
  slot: number;
  /** First frame the slot no longer plays (see `InputLogRecorder.leave`). */
  frame: number;
  /** The room's aggregate pause, when this departure changed it. */
  paused?: boolean;
  /** The host left while sharing A/V, which ends the sharing. */
  videoStopped: boolean;
}

/** A room as the lobby page lists it (T59). */
export interface RoomSummary {
  room: string;
  /** Null until the host has loaded the game, and always for stream play. */
  driver: string | null;
  status: RoomStatus;
  players: { slot: number; name: string }[];
  viewers: number;
}

/** Forget the live-join snapshot and who waits for one: the match changed. */
function dropSnapshot(room: Room): void {
  room.snapshot = null;
  room.waiting.clear();
  room.askedHost = null;
}

/** The lowest occupied player slot in a room (its host), or null if none. */
function lowestSlot(room: Room): number | null {
  const slots = [...room.members.values()]
    .map((m) => m.slot)
    .filter((slot): slot is number => slot !== null);
  return slots.length > 0 ? Math.min(...slots) : null;
}

/** Seated players in slot order, for the input-log start roster (T30). */
function seatedPlayers(room: Room): { slot: number; name: string }[] {
  return [...room.members.values()]
    .filter((m): m is RoomMember & { slot: number } => m.slot !== null)
    .sort((a, b) => a.slot - b.slot)
    .map((m) => ({ slot: m.slot, name: m.name }));
}

/**
 * Seated players with their token `sub`, in slot order (T34). The verifier uses
 * `userId` to write `match_players`; `sub` is the API's `users.id` (see the API
 * JWT issuance). Unlike {@link seatedPlayers} this carries the user id.
 */
function seatedRoster(room: Room): RosterPlayer[] {
  return [...room.members.values()]
    .filter((m): m is RoomMember & { slot: number } => m.slot !== null)
    .sort((a, b) => a.slot - b.slot)
    .map((m) => ({ slot: m.slot, userId: m.sub, name: m.name }));
}

/** A seated player at match end, with the user id the verifier persists (T34). */
export interface RosterPlayer {
  slot: number;
  userId: string;
  name: string;
}

/**
 * Largest frame advance accepted between hash comparisons (T25), and the
 * farthest a hash frame may sit from the room's start. Legitimate hashes
 * advance ~60 per report; the window (one hour of frames) tolerates a long
 * stall yet rejects an absurd frame that would strand the comparison far ahead
 * of the real game clock. Note a peer can always *suppress* detection by simply
 * not reporting; that is the verifier/anti-cheat's job (T33/T36), not the relay.
 */
const MAX_HASH_FRAME_JUMP = 60 * 60 * 60;

/**
 * A viewer may start from a snapshot up to this many frames old (5 s) and play
 * the inputs since then at high speed. For an older one the host is asked for a
 * new one (T74).
 */
const MAX_SNAPSHOT_AGE = 300;

export class RoomManager {
  private readonly rooms = new Map<string, Room>();
  private readonly byConnection = new Map<string, string>();
  private readonly verifier: TokenVerifier;
  private readonly now: () => number;
  /** Version of the relay's code, for the input logs (T80). */
  private readonly version: string | undefined;
  /** Departures per room that the dispatcher has not announced yet (T57). */
  private readonly departures = new Map<string, Departure[]>();
  /** Matches whose logs the dispatcher has not stored yet (T81). */
  private readonly finished: FinishedMatch[] = [];

  constructor(verifier: TokenVerifier, now: () => number = Date.now, version?: string) {
    this.verifier = verifier;
    this.now = now;
    this.version = version;
  }

  /** Verify the token and seat the connection. Throws TokenError/RelayError. */
  join(connectionId: string, request: JoinRequest): RoomMember {
    const claims = this.verifier.verify(request.token);
    const name = claims.name ?? "player";

    const currentRoom = this.byConnection.get(connectionId);
    if (currentRoom !== undefined && currentRoom !== request.room) {
      throw new RelayError(
        "already_joined",
        `connection is already in room ${currentRoom}`,
      );
    }

    const room = this.ensureRoom(request.room);

    const sameConnection = room.members.get(connectionId);
    // Everyone left the finished match, but a viewer kept the room open: the
    // next player starts a new match in it (T57).
    if (room.status === "ended" && request.role === "player" && lowestSlot(room) === null) {
      room.status = "waiting";
      room.start = null;
      room.game = null;
    }
    // Nobody can be seated in a running match: a new page has no copy of the
    // game to continue from, and taking a free lower slot would even make it
    // the host (T57). A returning player's old seat ends with its old socket.
    if (
      room.status === "playing" &&
      request.role === "player" &&
      (sameConnection?.slot ?? null) === null
    ) {
      throw new RelayError(
        "match_started",
        `the match in room ${room.id} has already started`,
      );
    }
    if (sameConnection) {
      if (sameConnection.role === request.role) {
        sameConnection.name = name;
        return sameConnection;
      }
      // Role change on a live connection: allocate before mutating so a
      // rejection (room_full) leaves the existing membership intact.
      const slot =
        request.role === "player"
          ? (sameConnection.slot ?? this.freeSlot(room))
          : null;
      const vacated = slot === null ? sameConnection.slot : null;
      sameConnection.name = name;
      sameConnection.role = request.role;
      sameConnection.slot = slot;
      sameConnection.peer = slot ?? room.nextViewer++;
      sameConnection.ready = false;
      this.vacate(room, vacated);
      return sameConnection;
    }

    // Same user reconnecting on a new socket: reattach in place, preserving the
    // existing slot when the role is unchanged. Allocate before mutating so a
    // rejected role switch (room_full) does not drop the prior membership.
    // A viewer comes back as another one (T82): it may as well be the same user on
    // a second device, and the two would keep taking the place from each other.
    const again = request.role === "viewer" && streamRoomName(room.id) === null;
    const reconnect = [...room.members.values()].find(
      (m) => m.sub === claims.sub && !(again && m.role === "viewer"),
    );
    if (reconnect) {
      const slot =
        request.role === "player" ? (reconnect.slot ?? this.freeSlot(room)) : null;
      room.members.delete(reconnect.connectionId);
      this.byConnection.delete(reconnect.connectionId);
      const member: RoomMember = {
        connectionId,
        sub: claims.sub,
        name,
        role: request.role,
        slot,
        peer: slot ?? room.nextViewer++,
        ready: reconnect.ready,
      };
      room.members.set(connectionId, member);
      this.byConnection.set(connectionId, room.id);
      if (slot === null) this.vacate(room, reconnect.slot);
      return member;
    }

    const slot = request.role === "player" ? this.freeSlot(room) : null;
    const member: RoomMember = {
      connectionId,
      sub: claims.sub,
      name,
      role: request.role,
      slot,
      peer: slot ?? room.nextViewer++,
      ready: false,
    };
    room.members.set(connectionId, member);
    this.byConnection.set(connectionId, room.id);
    return member;
  }

  /** Remove a connection; returns the room id it was in, if any. */
  leave(connectionId: string): string | undefined {
    const roomId = this.byConnection.get(connectionId);
    if (roomId === undefined) return undefined;
    this.byConnection.delete(connectionId);
    const room = this.rooms.get(roomId);
    if (room) {
      const slot = room.members.get(connectionId)?.slot ?? null;
      room.members.delete(connectionId);
      room.waiting.delete(connectionId);
      this.vacate(room, slot);
      if (room.members.size === 0) {
        this.rooms.delete(roomId);
        this.departures.delete(roomId);
      }
    }
    return roomId;
  }

  /**
   * `slot` was just emptied. In a running match the others play on without it,
   * so record from which frame it is gone (T57). The next lowest slot becomes
   * the host by itself; when nobody is left the match is over.
   */
  private vacate(room: Room, slot: number | null): void {
    if (slot === null || room.status !== "playing") return;
    // A hidden tab that disconnects must not leave the room paused forever.
    const resumed = room.paused.delete(slot) && room.paused.size === 0;
    room.hashes.delete(slot);
    const host = lowestSlot(room);
    if (host === null) {
      // The last player closed the page or lost the connection without a
      // `game.end` (T81): the match ends with the last frame it has inputs for.
      const { log } = room;
      const played = log !== null && log.lastFrame() >= room.start!.startFrame;
      if (!played) room.log = null;
      this.finish(room, played ? log.leave(slot) - 1 : 0);
      return;
    }
    const videoStopped = room.video && slot < host;
    if (videoStopped) room.video = false;
    const start = room.start!;
    const departure: Departure = {
      slot,
      frame: room.log?.leave(slot) ?? start.startFrame + start.inputDelay,
      videoStopped,
      ...(resumed ? { paused: false } : {}),
    };
    this.departures.set(room.id, [...(this.departures.get(room.id) ?? []), departure]);
  }

  /** Departures since the last call, for the dispatcher to announce (T57). */
  takeDepartures(roomId: string): Departure[] {
    const departures = this.departures.get(roomId) ?? [];
    this.departures.delete(roomId);
    return departures;
  }

  /** Everyone who has left the running match so far (T57). */
  departed(roomId: string): { slot: number; frame: number }[] {
    return this.rooms.get(roomId)?.log?.departed() ?? [];
  }

  /**
   * Route `message` to the slot it names; returns the target and sender slots.
   * In a stream room the host also signals with viewers, by their own numbers.
   */
  signal(
    connectionId: string,
    message: RtcSignal,
  ): { target: string; from: number } {
    const room = this.roomOf(connectionId, "signal");
    const sender = room.members.get(connectionId);
    const stream = streamRoomName(room.id) !== null;
    if (!sender || (sender.slot === null && !stream)) {
      throw new RelayError("not_joined", "only seated players can signal");
    }
    if (sender.slot === null && message.to !== lowestSlot(room)) {
      throw new RelayError("not_host", "a viewer can only signal the host");
    }
    const target = [...room.members.values()].find(
      (m) => m.peer === message.to && (m.slot !== null || stream),
    );
    if (!target) {
      throw new RelayError("unknown_peer", `no player in slot ${message.to}`);
    }
    return { target: target.connectionId, from: sender.peer };
  }

  /**
   * Record the host's `game.set` (T30): the game + DIPs identity that fills
   * `room.state` and seeds the input log. Only the host (lowest occupied player
   * slot) may set it, and only while the room is still `waiting`.
   */
  setGame(connectionId: string, message: GameSet): { roomId: string; from: number } {
    const room = this.roomOf(connectionId, "game.set");
    const sender = room.members.get(connectionId);
    if (!sender || sender.slot === null) {
      throw new RelayError("not_joined", "only seated players can set a game");
    }
    const hostSlot = lowestSlot(room);
    if (sender.slot !== hostSlot) {
      throw new RelayError(
        "not_host",
        `slot ${sender.slot} cannot set the game; host is slot ${hostSlot}`,
      );
    }
    if (room.status !== "waiting") {
      throw new RelayError("already_started", `room ${room.id} has already started`);
    }
    room.game = {
      driver: message.driver,
      coreHash: message.coreHash,
      mameCommit: message.mameCommit,
      romHash: message.romHash,
      dips: { ...message.dips },
    };
    return { roomId: room.id, from: sender.slot };
  }

  /**
   * Record the host's `game.start` on the room and flip it to `playing`.
   * The host is the lowest occupied player slot. Returns the room id and the
   * authoritative sender slot.
   */
  begin(connectionId: string, message: GameStart): { roomId: string; from: number } {
    const room = this.roomOf(connectionId, "game.start");
    const sender = room.members.get(connectionId);
    if (!sender || sender.slot === null) {
      throw new RelayError("not_joined", "only seated players can start a game");
    }
    const hostSlot = lowestSlot(room);
    if (sender.slot !== hostSlot) {
      throw new RelayError(
        "not_host",
        `slot ${sender.slot} cannot start; host is slot ${hostSlot}`,
      );
    }
    if (room.status === "playing") {
      throw new RelayError("already_started", `room ${room.id} has already started`);
    }
    room.status = "playing";
    room.start = { startFrame: message.startFrame, inputDelay: message.inputDelay };
    // Match start time for the matches row (T34 metadata; not the emulation path).
    room.startedAt = this.now();
    // A new match invalidates any live-join snapshot from a previous one (T31).
    dropSnapshot(room);
    // A new match starts with A/V sharing off; the host re-opts in (T41).
    room.video = false;
    room.hashFrame = -1;
    room.hashes.clear();
    // A new match starts unpaused (T29).
    room.paused.clear();
    // A new match starts with no recorded live scores (T32).
    room.scores.clear();
    // Seated roster with user ids, frozen at start for the verifier (T34).
    room.roster = seatedRoster(room);
    // Open the input log when the host has set the game (T30); without a
    // `game.set` there is no match identity to log, so no log is recorded.
    room.log = room.game
      ? new InputLogRecorder(room.id, room.game, {
          frame: message.startFrame,
          inputDelay: message.inputDelay,
          players: seatedPlayers(room),
        }, this.version)
      : null;
    this.logViewers(room);
    return { roomId: room.id, from: sender.slot };
  }

  /**
   * Append a seated player's binary input packet to the open log (T30) and
   * report where a valid packet should be fanned out (T31). A non-seated
   * sender, a room that is not `playing`, a malformed packet or a packet
   * claiming another slot is rejected with an empty fan-out. `fanout` lists
   * every other member (the packet is authenticated, so it is safe to relay).
   */
  recordInput(
    connectionId: string,
    bytes: Uint8Array,
  ): { recorded: boolean; fanout: string[] } {
    const deny = { recorded: false, fanout: [] };
    // Binary input is best-effort: a frame from a connection that is not a
    // seated player in a playing room is silently ignored rather than answered
    // with a JSON error (there is no useful reply to a stray binary frame).
    const roomId = this.byConnection.get(connectionId);
    const room = roomId === undefined ? undefined : this.rooms.get(roomId);
    if (!room) return deny;
    const sender = room.members.get(connectionId);
    if (!sender || sender.slot === null) return deny;
    if (room.status !== "playing" || !room.log) return deny;
    let packet: InputPacket;
    try {
      packet = decodeInput(bytes);
    } catch {
      return deny;
    }
    // The packet's `player` is untrusted (client-supplied). The authenticated
    // connection owns exactly one slot, so a frame claiming another slot is
    // dropped and **never fanned out**: without this a seated player could
    // pre-seed a victim's slot for peers/viewers (first-write-wins) and forge
    // their inputs. Mirrors `hash`, which stamps sender.slot rather than
    // trusting the wire.
    if (packet.player !== sender.slot) return deny;
    const recorded = room.log.append(packet);
    const fanout = [...room.members.keys()].filter((id) => id !== connectionId);
    return { recorded, fanout };
  }

  /**
   * Close the match on the host's `game.end` (T30). Only the host (lowest
   * occupied player slot) in a `playing` room may end; the room becomes
   * `ended` and the input log (if any) goes to `takeFinished` for storage.
   */
  end(
    connectionId: string,
    message: GameEnd,
  ): { roomId: string; from: number } {
    const room = this.roomOf(connectionId, "game.end");
    const sender = room.members.get(connectionId);
    if (!sender || sender.slot === null) {
      throw new RelayError("not_joined", "only seated players can end a game");
    }
    if (room.status !== "playing") {
      throw new RelayError("not_playing", `room ${room.id} is not playing`);
    }
    const hostSlot = lowestSlot(room);
    if (sender.slot !== hostSlot) {
      throw new RelayError(
        "not_host",
        `slot ${sender.slot} cannot end; host is slot ${hostSlot}`,
      );
    }
    this.finish(room, message.frame);
    return { roomId: room.id, from: sender.slot };
  }

  /**
   * The match in `room` is over; its last frame is `lastFrame`. The log, if there
   * is one, waits in `takeFinished` for the dispatcher to store it.
   */
  private finish(room: Room, lastFrame: number): void {
    room.status = "ended";
    dropSnapshot(room);
    room.video = false;
    const recorder = room.log;
    room.log = null;
    if (!recorder) return;
    const endedAt = this.now();
    const startedAt = room.startedAt ?? endedAt;
    // Per-slot live scores captured during the match (T32), aligned to the log's
    // start roster and defaulting an unreported slot to 0.
    const scores = recorder.startPlayers().map((player) => ({
      slot: player.slot,
      score: room.scores.get(player.slot) ?? 0,
    }));
    this.finished.push({
      roomId: room.id,
      log: recorder.close(lastFrame, scores, startedAt, endedAt),
      // The roster with user ids and the match window, for the verifier's
      // matches/match_players write (T34). The roster is the one frozen at
      // game.start, so it matches the input log's start players.
      roster: room.roster ?? seatedRoster(room),
      startedAt,
      endedAt,
    });
  }

  /** Matches that ended since the last call, to be stored (T81). */
  takeFinished(): FinishedMatch[] {
    return this.finished.splice(0);
  }

  /**
   * Record a seated player's ready flag. Only seated players may toggle; a
   * viewer or unjoined connection is rejected with `not_joined`. Returns the
   * room id and the authoritative sender slot (client-supplied `player` is
   * ignored). (docs/contracts/ws-messages.md, T27.)
   */
  setReady(
    connectionId: string,
    message: PlayerReady,
  ): { roomId: string; from: number } {
    const room = this.roomOf(connectionId, "player.ready");
    const sender = room.members.get(connectionId);
    if (!sender || sender.slot === null) {
      throw new RelayError("not_joined", "only seated players can set ready");
    }
    sender.ready = message.ready;
    return { roomId: room.id, from: sender.slot };
  }

  /**
   * Record a seated player's collaborative pause toggle (T29). Only seated
   * players in a `playing` room may toggle (`not_joined`/`not_playing`
   * otherwise); the client-supplied `player` is ignored. Returns the room id,
   * the authoritative sender slot and the **aggregate** pause state — true while
   * any seated player is paused — so a single resume cannot unpause a peer that
   * is still hidden (docs/contracts/ws-messages.md).
   */
  setPause(
    connectionId: string,
    message: PlayerPause,
  ): { roomId: string; from: number; paused: boolean } {
    const room = this.roomOf(connectionId, "player.pause");
    const sender = room.members.get(connectionId);
    if (!sender || sender.slot === null) {
      throw new RelayError("not_joined", "only seated players can pause");
    }
    if (room.status !== "playing") {
      throw new RelayError("not_playing", `room ${room.id} has not started`);
    }
    if (message.paused) room.paused.add(sender.slot);
    else room.paused.delete(sender.slot);
    return { roomId: room.id, from: sender.slot, paused: room.paused.size > 0 };
  }

  /**
   * Record a seated player's frame hash for desync detection (T25, docs/03).
   * Hashes are compared per frame across players; a genuine same-frame
   * disagreement is reported so the caller can broadcast `desync`. Only seated
   * players in a `playing` room may report; a repeated hash from the same slot
   * for the same frame is ignored (first write wins) and a stale frame is
   * dropped, so a driven peer cannot flap the comparison.
   */
  recordHash(connectionId: string, message: HashMessage): HashResult {
    const room = this.roomOf(connectionId, "hash");
    const sender = room.members.get(connectionId);
    if (!sender || sender.slot === null) {
      throw new RelayError("not_joined", "only seated players can report a hash");
    }
    if (room.status !== "playing") {
      throw new RelayError("not_playing", `room ${room.id} has not started`);
    }
    if (message.frame < room.hashFrame) {
      return { roomId: room.id, slot: sender.slot, frame: message.frame, mismatch: false };
    }
    // A single peer must not be able to suppress detection by announcing an
    // absurd frame (which would strand `hashFrame` past every real one). Ignore
    // any frame further than a generous window from the room's start, and any
    // jump larger than that window; legitimate hashes advance ~60 per report.
    const origin = room.start?.startFrame ?? 0;
    if (
      message.frame > origin + MAX_HASH_FRAME_JUMP ||
      (room.hashFrame >= 0 && message.frame - room.hashFrame > MAX_HASH_FRAME_JUMP)
    ) {
      return { roomId: room.id, slot: sender.slot, frame: message.frame, mismatch: false };
    }
    if (message.frame > room.hashFrame) {
      room.hashFrame = message.frame;
      room.hashes.clear();
    }
    if (room.hashes.has(sender.slot)) {
      return { roomId: room.id, slot: sender.slot, frame: message.frame, mismatch: false };
    }
    let mismatch = false;
    for (const value of room.hashes.values()) {
      if (value !== message.crc32) mismatch = true;
    }
    room.hashes.set(sender.slot, message.crc32);
    return { roomId: room.id, slot: sender.slot, frame: message.frame, mismatch };
  }

  /**
   * Record a seated player's live score (T32). Only a seated player in a
   * `playing` room may report (`not_joined`/`not_playing` otherwise); the
   * client-supplied `player` is ignored and the sender's own slot is used, so a
   * client cannot forge another slot's score. Last write wins; the latest value
   * per slot is written into the input log's `end.scores` on `game.end`.
   */
  recordScore(
    connectionId: string,
    message: ScoreLive,
  ): { roomId: string; from: number; score: number } {
    const room = this.roomOf(connectionId, "score.live");
    const sender = room.members.get(connectionId);
    if (!sender || sender.slot === null) {
      throw new RelayError("not_joined", "only seated players can report a score");
    }
    if (room.status !== "playing") {
      throw new RelayError("not_playing", `room ${room.id} has not started`);
    }
    room.scores.set(sender.slot, message.score);
    return { roomId: room.id, from: sender.slot, score: message.score };
  }

  /**
   * Validate a host's `state.snapshot` for desync recovery (T25, docs/03). Only
   * the host (lowest occupied player slot) in a `playing` room may send one; the
   * relay then fans it out to the other members.
   */
  snapshotForResync(
    connectionId: string,
  ): { roomId: string; from: number } {
    const room = this.roomOf(connectionId, "state.snapshot");
    const sender = room.members.get(connectionId);
    if (!sender || sender.slot === null) {
      throw new RelayError("not_joined", "only seated players can send a snapshot");
    }
    if (room.status !== "playing") {
      throw new RelayError("not_playing", `room ${room.id} has not started`);
    }
    const hostSlot = lowestSlot(room);
    if (sender.slot !== hostSlot) {
      throw new RelayError(
        "not_host",
        `slot ${sender.slot} cannot send a snapshot; host is slot ${hostSlot}`,
      );
    }
    return { roomId: room.id, from: sender.slot };
  }

  /** Every room somebody is seated in, for the lobby page (T59). */
  list(): RoomSummary[] {
    return [...this.rooms.values()]
      .map((room) => {
        const players = seatedPlayers(room);
        return {
          room: room.id,
          driver: room.game?.driver ?? null,
          status: room.status,
          players,
          viewers: room.members.size - players.length,
        };
      })
      .filter((room) => room.players.length > 0);
  }

  /** A `room.state` snapshot for the connection's room. */
  snapshot(connectionId: string): RoomState {
    const room = this.roomOf(connectionId, "snapshot");
    const players = [...room.members.values()]
      .filter((m): m is RoomMember & { slot: number } => m.slot !== null)
      .sort((a, b) => a.slot - b.slot)
      .map((m) => ({ slot: m.slot, name: m.name, ready: m.ready }));
    return {
      t: "room.state",
      room: room.id,
      self: room.members.get(connectionId)?.slot ?? null,
      players,
      game: room.game?.driver ?? null,
      coreHash: room.game?.coreHash ?? null,
      romHash: room.game?.romHash ?? null,
      dips: room.game ? { ...room.game.dips } : {},
      status: room.status,
    };
  }

  /**
   * Record the host's live-join snapshot (T31). Only the host (lowest occupied
   * player slot) in a `playing` room may publish one. Returns the viewers that
   * waited for it and can start now (T74).
   */
  recordViewerSnapshot(
    connectionId: string,
    message: ViewerSnapshot,
  ): { roomId: string; waiting: string[] } {
    const room = this.roomOf(connectionId, "viewer.snapshot");
    const sender = room.members.get(connectionId);
    if (!sender || sender.slot === null) {
      throw new RelayError("not_joined", "only seated players can publish a snapshot");
    }
    if (room.status !== "playing") {
      throw new RelayError("not_playing", `room ${room.id} has not started`);
    }
    const hostSlot = lowestSlot(room);
    if (sender.slot !== hostSlot) {
      throw new RelayError(
        "not_host",
        `slot ${sender.slot} cannot publish a snapshot; host is slot ${hostSlot}`,
      );
    }
    room.snapshot = { frame: message.frame, blobUrl: message.blobUrl };
    room.askedHost = null;
    const waiting = [...room.waiting];
    room.waiting.clear();
    return { roomId: room.id, waiting };
  }

  /**
   * A viewer needs a start point (T74). Returns its handshake when a recent
   * snapshot is at hand; otherwise the viewer waits for the next one, which
   * {@link snapshotRequest} asks for. Null as well when there is nothing to watch.
   */
  admitViewer(connectionId: string): ViewerState | null {
    const state = this.viewerState(connectionId);
    if (!state) return null;
    const room = this.roomOf(connectionId, "viewer");
    this.logViewers(room);
    const last = room.log?.lastFrame() ?? state.startFrame;
    if (state.snapshot && last - state.snapshot.frame <= MAX_SNAPSHOT_AGE) return state;
    room.waiting.add(connectionId);
    return null;
  }

  /** Note in the input log who watches (T80). A stream's watchers replay nothing. */
  private logViewers(room: Room): void {
    if (streamRoomName(room.id) !== null) return;
    for (const member of room.members.values()) {
      if (member.role === "viewer") room.log?.addViewer(member.peer);
    }
  }

  /**
   * Keep a viewer's report for the input log (T80). One that comes just after
   * the match ended, or from somebody who is not watching, is dropped.
   */
  recordViewerStats(connectionId: string, stats: ViewerStats): void {
    const room = this.roomOf(connectionId, "viewer.stats");
    const member = room.members.get(connectionId);
    if (member?.role === "viewer") room.log?.viewerStats(member.peer, stats);
  }

  /**
   * The host connection to ask for a snapshot, or null when no viewer waits or
   * this host was asked already. A new host is asked again (T74).
   */
  snapshotRequest(roomId: string): string | null {
    const room = this.rooms.get(roomId);
    if (!room || room.status !== "playing" || room.waiting.size === 0) return null;
    const hostSlot = lowestSlot(room);
    const host = [...room.members.values()].find((m) => m.slot === hostSlot);
    if (!host || host.connectionId === room.askedHost) return null;
    room.askedHost = host.connectionId;
    return host.connectionId;
  }

  /** Viewer connections in a room, optionally excluding one (T31). */
  viewerTargets(roomId: string, exceptConnectionId?: string): string[] {
    const room = this.rooms.get(roomId);
    if (!room) return [];
    return [...room.members.values()]
      .filter((m) => m.role === "viewer" && m.connectionId !== exceptConnectionId)
      .map((m) => m.connectionId);
  }

  /** The live-join handshake for a viewer, or null (not a viewer / not playing). */
  viewerState(connectionId: string): ViewerState | null {
    const roomId = this.byConnection.get(connectionId);
    const room = roomId === undefined ? undefined : this.rooms.get(roomId);
    if (!room || !room.game || !room.start || room.status !== "playing") return null;
    const member = room.members.get(connectionId);
    if (!member || member.role !== "viewer") return null;
    return {
      t: "viewer.state",
      room: room.id,
      driver: room.game.driver,
      coreHash: room.game.coreHash,
      mameCommit: room.game.mameCommit,
      romHash: room.game.romHash,
      dips: { ...room.game.dips },
      startFrame: room.start.startFrame,
      inputDelay: room.start.inputDelay,
      // Everyone who played: a player who has left still has inputs between the
      // snapshot and its departure (T57).
      players: room.log?.startPlayers() ?? seatedPlayers(room),
      snapshot: room.snapshot ? { ...room.snapshot } : null,
      video: room.video,
    };
  }

  /** Every viewer's live-join handshake in a room (T31). */
  viewerStates(roomId: string): { connectionId: string; message: ViewerState }[] {
    const out: { connectionId: string; message: ViewerState }[] = [];
    for (const connectionId of this.viewerTargets(roomId)) {
      const message = this.viewerState(connectionId);
      if (message) out.push({ connectionId, message });
    }
    return out;
  }

  /** Whether a room's host has enabled the LiveKit A/V fallback (T41). */
  videoEnabled(roomId: string): boolean {
    return this.rooms.get(roomId)?.video ?? false;
  }

  /**
   * Record the host's A/V opt-in (`video.set`, T41). Only the host (lowest
   * occupied player slot) in a `playing` room may toggle it. Returns the room id
   * and the authoritative sender slot.
   */
  setVideo(
    connectionId: string,
    enabled: boolean,
  ): { roomId: string; from: number } {
    const room = this.roomOf(connectionId, "video.set");
    const sender = room.members.get(connectionId);
    if (!sender || sender.slot === null) {
      throw new RelayError("not_joined", "only seated players can toggle A/V");
    }
    const hostSlot = lowestSlot(room);
    if (sender.slot !== hostSlot) {
      throw new RelayError(
        "not_host",
        `slot ${sender.slot} cannot toggle A/V; host is slot ${hostSlot}`,
      );
    }
    if (room.status !== "playing") {
      throw new RelayError("not_playing", `room ${room.id} has not started`);
    }
    room.video = enabled;
    return { roomId: room.id, from: sender.slot };
  }

  /**
   * The LiveKit grants for every member of a room (T41): the host (lowest
   * occupied player slot) may publish, everyone else subscribes only. The
   * identity is the member's join-token `sub`, unique within the room.
   */
  livekitGrants(roomId: string): LivekitGrant[] {
    const room = this.rooms.get(roomId);
    if (!room) return [];
    const hostSlot = lowestSlot(room);
    return [...room.members.values()].map((m) => ({
      connectionId: m.connectionId,
      identity: m.sub,
      name: m.name,
      canPublish: m.slot !== null && m.slot === hostSlot,
    }));
  }

  /** The LiveKit grant for one connection, or null if it is not a member (T41). */
  livekitGrant(connectionId: string): LivekitGrant | null {
    const roomId = this.byConnection.get(connectionId);
    const room = roomId === undefined ? undefined : this.rooms.get(roomId);
    if (!room) return null;
    const member = room.members.get(connectionId);
    if (!member) return null;
    const hostSlot = lowestSlot(room);
    return {
      connectionId,
      identity: member.sub,
      name: member.name,
      canPublish: member.slot !== null && member.slot === hostSlot,
    };
  }

  /**
   * Recorded inputs to resend to a stalled seated player (T31 stall recovery):
   * frames from `fromFrame` to the highest recorded frame. A non-seated sender
   * or a non-playing room is rejected, mirroring `hash`/`input`.
   */
  resyncFrom(
    connectionId: string,
    fromFrame: number,
  ): { roomId: string; frames: Uint8Array[] } {
    const room = this.roomOf(connectionId, "input.request");
    const sender = room.members.get(connectionId);
    if (!sender || sender.slot === null) {
      throw new RelayError("not_joined", "only seated players can request a resync");
    }
    if (room.status !== "playing") {
      throw new RelayError("not_playing", `room ${room.id} has not started`);
    }
    return { roomId: room.id, frames: this.catchUpPackets(room.id, fromFrame) };
  }

  /**
   * Encoded catch-up packets for a joining viewer: the recorded inputs from
   * `fromFrame` to the highest recorded frame (T31). Empty without an open log.
   */
  catchUpPackets(roomId: string, fromFrame: number): Uint8Array[] {
    const room = this.rooms.get(roomId);
    if (!room?.log) return [];
    return room.log.since(fromFrame).map((packet) => encodeInput(packet));
  }

  /** The room a connection is in, or undefined. */
  roomIdOf(connectionId: string): string | undefined {
    return this.byConnection.get(connectionId);
  }

  /** Connections to notify about a room change (empty if the room is gone). */
  broadcastTargets(roomId: string): string[] {
    const room = this.rooms.get(roomId);
    return room ? [...room.members.keys()] : [];
  }

  private ensureRoom(roomId: string): Room {
    let room = this.rooms.get(roomId);
    if (!room) {
      room = {
        id: roomId,
        members: new Map(),
        nextViewer: PLAYER_SLOTS,
        status: "waiting",
        start: null,
        game: null,
        log: null,
        snapshot: null,
        waiting: new Set(),
        askedHost: null,
        video: false,
        hashFrame: -1,
        hashes: new Map(),
        paused: new Set(),
        scores: new Map(),
        startedAt: null,
        roster: null,
      };
      this.rooms.set(roomId, room);
    }
    return room;
  }

  private roomOf(connectionId: string, action: string): Room {
    const roomId = this.byConnection.get(connectionId);
    const room = roomId === undefined ? undefined : this.rooms.get(roomId);
    if (!room) {
      throw new RelayError("not_joined", `connection is not in a room (${action})`);
    }
    return room;
  }

  private freeSlot(room: Room): number {
    const used = new Set(
      [...room.members.values()]
        .map((m) => m.slot)
        .filter((slot): slot is number => slot !== null),
    );
    for (let slot = 0; slot < PLAYER_SLOTS; slot++) {
      if (!used.has(slot)) return slot;
    }
    throw new RelayError("room_full", `room ${room.id} has no free player slot`);
  }
}
