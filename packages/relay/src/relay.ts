/**
 * Transport-agnostic relay dispatcher: validates client messages against the
 * protocol union and routes them to {@link RoomManager}. The socket binding
 * (server.ts) only parses frames and serialises the returned messages.
 */
import { randomUUID } from "node:crypto";
import {
  clientMessage,
  type ServerMessage,
  type ViewerState,
} from "@wma/protocol";
import { gzipInputLog, inputLogKey } from "./input-log.ts";
import { mintLivekitToken, type LivekitConfig } from "./livekit.ts";
import { RelayError, RoomManager, type LivekitGrant, type RoomSummary } from "./room.ts";
import { TokenError, type TokenVerifier } from "./token.ts";

export interface Outbound {
  connectionId: string;
  message: ServerMessage;
  /**
   * Binary frames to send after the JSON message (T31): a joining viewer's
   * catch-up inputs, delivered right after its `viewer.state`.
   */
  frames?: Uint8Array[];
}

/** A standalone binary frame fanned out to a member (T31 input fan-out). */
export interface BinaryOutbound {
  connectionId: string;
  binary: Uint8Array;
}

/** Any outbound entry the socket binding must serialise. */
export type RelayOut = Outbound | BinaryOutbound;

/** A closed match log handed to the caller for storage (T30). */
export interface ClosedLog {
  room: string;
  /** Object-storage key of the gzip(JSON) artifact (docs/contracts/input-log.md). */
  replayKey: string;
  driver: string;
  coreHash: string;
  mameCommit: string;
  /** Match identity copied from the log's meta (T34, for the matches row). */
  romHash: string;
  dips: Record<string, string | number>;
  mode: "solo" | "coop";
  /** Seated players with user ids, in slot order (T34). */
  players: { slot: number; userId: string; name: string }[];
  /** ISO timestamps of the match window (T34 metadata). */
  startedAt: string;
  endedAt: string;
  bytes: Uint8Array;
}

export interface Relay {
  /** Handle one decoded JSON message; returns messages to send. */
  handle(connectionId: string, value: unknown): Outbound[];
  /** Handle one binary input frame; returns binary fan-out frames (T31). */
  input(connectionId: string, bytes: Uint8Array): BinaryOutbound[];
  /** Handle a disconnect; returns the resulting room.state broadcasts. */
  leave(connectionId: string): Outbound[];
  /** The rooms people are in right now, for the lobby page (T59). */
  rooms(): RoomSummary[];
}

function errorOut(connectionId: string, code: string, message: string): Outbound[] {
  return [{ connectionId, message: { t: "error", code, message } }];
}

export function createRelay({
  verifier,
  log,
  onLogClosed,
  livekit,
  now,
  version,
}: {
  verifier: TokenVerifier;
  /** Optional structured logger for desync/resync events (T25). */
  log?: (event: string, fields: Record<string, unknown>) => void;
  /** Called with a closed match log to persist (T30). */
  onLogClosed?: (closed: ClosedLog) => void;
  /** LiveKit issuer config; A/V is unavailable when omitted (T41). */
  livekit?: LivekitConfig;
  /** Clock for match metadata timestamps (T34); injectable for tests. */
  now?: () => number;
  /** Version of this code, kept in every input log (T80). */
  version?: string;
}): Relay {
  const rooms = new RoomManager(verifier, now, version);

  function snapshotOut(roomId: string): Outbound[] {
    return rooms
      .broadcastTargets(roomId)
      .map((connectionId) => ({ connectionId, message: rooms.snapshot(connectionId) }));
  }

  /**
   * Tell the room who left a running match (T57). It goes out before the new
   * room.state, so a peer knows a slot is gone before it drops out of the list.
   */
  function departuresOut(roomId: string): Outbound[] {
    return rooms.takeDepartures(roomId).flatMap((left): Outbound[] => {
      log?.("player-left", { room: roomId, slot: left.slot, frame: left.frame });
      const messages: ServerMessage[] = [
        { t: "player.left", player: left.slot, frame: left.frame },
      ];
      if (left.paused !== undefined) {
        messages.push({ t: "player.pause", paused: left.paused, player: left.slot });
      }
      if (left.videoStopped) messages.push({ t: "video.set", enabled: false });
      return messages.flatMap((message) =>
        rooms
          .broadcastTargets(roomId)
          .map((connectionId) => ({ connectionId, message })),
      );
    });
  }

  /** Every viewer's live-join handshake in a room (T31). */
  function viewerStateOut(roomId: string): Outbound[] {
    return rooms.viewerStates(roomId);
  }

  /**
   * Start one viewer (T31): the handshake with the inputs since its snapshot, to
   * fast-forward to live, then who has left the match.
   */
  function handshakeOut(connectionId: string, state: ViewerState, roomId: string): Outbound[] {
    const fromFrame = state.snapshot ? state.snapshot.frame + 1 : state.startFrame;
    return [
      { connectionId, message: state, frames: rooms.catchUpPackets(roomId, fromFrame) },
      ...rooms.departed(roomId).map(
        (left): Outbound => ({
          connectionId,
          message: { t: "player.left", player: left.slot, frame: left.frame },
        }),
      ),
    ];
  }

  /** Ask the host for a snapshot when a viewer waits for one (T74). */
  function requestOut(roomId: string): Outbound[] {
    const host = rooms.snapshotRequest(roomId);
    if (host === null) return [];
    log?.("viewer-snapshot-request", { room: roomId });
    return [{ connectionId: host, message: { t: "viewer.snapshot.request" } }];
  }

  /** Store the logs of matches that just ended, however they ended (T30, T81). */
  function storeFinished(): void {
    for (const { roomId, log: closed, roster, startedAt, endedAt } of rooms.takeFinished()) {
      const replayKey = inputLogKey(roomId, randomUUID());
      log?.("input-log", {
        room: roomId,
        replayKey,
        frames: closed.frames.length,
        players: closed.start.players.length,
        viewers: closed.diagnostics?.viewers.length ?? 0,
      });
      onLogClosed?.({
        room: roomId,
        replayKey,
        driver: closed.meta.driver,
        coreHash: closed.meta.core_hash,
        mameCommit: closed.meta.mame_commit,
        romHash: closed.meta.rom_hash,
        dips: closed.meta.dips,
        mode: closed.meta.mode,
        players: roster,
        startedAt: new Date(startedAt).toISOString(),
        endedAt: new Date(endedAt).toISOString(),
        bytes: gzipInputLog(closed),
      });
    }
  }

  /** A member's LiveKit join credentials (T41); requires `livekit` config. */
  function accessOut(grant: LivekitGrant, roomId: string): Outbound {
    const config = livekit!;
    const token = mintLivekitToken(config, {
      identity: grant.identity,
      name: grant.name,
      room: roomId,
      canPublish: grant.canPublish,
    });
    return {
      connectionId: grant.connectionId,
      message: { t: "livekit.access", url: config.url, room: roomId, token },
    };
  }

  return {
    rooms: () => rooms.list(),
    handle(connectionId: string, value: unknown): Outbound[] {
      const parsed = clientMessage.safeParse(value);
      if (!parsed.success) {
        return errorOut(connectionId, "bad_message", "malformed relay message");
      }
      const message = parsed.data;

      try {
        switch (message.t) {
          case "room.join": {
            const member = rooms.join(connectionId, {
              room: message.room,
              role: message.role,
              token: message.token,
            });
            const roomId = rooms.roomIdOf(member.connectionId);
            // The last player may have turned into a viewer, which ends the match.
            storeFinished();
            if (!roomId) return [];
            const out: Outbound[] = [...departuresOut(roomId), ...snapshotOut(roomId)];
            // A viewer joining a playing match gets the match identity and a
            // recent snapshot, or waits until the host has made one (T31, T74).
            if (member.role === "viewer") {
              const state = rooms.admitViewer(member.connectionId);
              if (state) out.push(...handshakeOut(member.connectionId, state, roomId));
            }
            out.push(...requestOut(roomId));
            // A member joining while the host is sharing A/V gets its LiveKit
            // credentials right after the handshake (T41).
            if (livekit && rooms.videoEnabled(roomId)) {
              const grant = rooms.livekitGrant(member.connectionId);
              if (grant) out.push(accessOut(grant, roomId));
            }
            return out;
          }
          case "player.ready": {
            // Stamp the sender's own slot and fan the toggle out, then reflect
            // the new flags in everyone's room.state (T27, docs/contracts).
            const { roomId, from } = rooms.setReady(connectionId, message);
            const toggles: Outbound[] = rooms
              .broadcastTargets(roomId)
              .map((target) => ({
                connectionId: target,
                message: { ...message, player: from },
              }));
            return [...toggles, ...snapshotOut(roomId)];
          }
          case "player.pause": {
            // A seated player's pause toggle pauses the whole room; the relay
            // aggregates the paused slots and fans one boolean out to every
            // member (players + viewers) with the sender slot stamped (T29).
            const { roomId, from, paused } = rooms.setPause(connectionId, message);
            return rooms
              .broadcastTargets(roomId)
              .map((target) => ({
                connectionId: target,
                message: { t: "player.pause" as const, paused, player: from },
              }));
          }
          case "rtc.signal": {
            const { target, from } = rooms.signal(connectionId, message);
            return [{ connectionId: target, message: { ...message, from } }];
          }
          case "game.set": {
            // The host's game + DIPs is stored on the room and fanned out so
            // every member sees the match identity; room.state now carries the
            // driver/core/rom hashes (T30, docs/contracts/ws-messages.md).
            const { roomId } = rooms.setGame(connectionId, message);
            const sets: Outbound[] = rooms
              .broadcastTargets(roomId)
              .map((target) => ({ connectionId: target, message }));
            return [...sets, ...snapshotOut(roomId)];
          }
          case "game.start": {
            // The host's start is fanned out to the whole room so every peer
            // agrees on startFrame/inputDelay, and the updated room.state flips
            // status to "playing" for the lobby UI (T24, docs/03).
            const { roomId } = rooms.begin(connectionId, message);
            const starts: Outbound[] = rooms
              .broadcastTargets(roomId)
              .map((target) => ({ connectionId: target, message }));
            // Viewers that joined before the start learn the roster/delay too (T31).
            return [...starts, ...snapshotOut(roomId), ...viewerStateOut(roomId)];
          }
          case "video.set": {
            // The host toggles the LiveKit A/V fallback (T41). The relay records
            // the flag and fans it out; when enabling it also sends every member
            // its own LiveKit join credentials. A relay without LiveKit
            // configured rejects the toggle rather than silently accepting it.
            if (!livekit) {
              return errorOut(connectionId, "unsupported", "LiveKit is not configured");
            }
            const { roomId } = rooms.setVideo(connectionId, message.enabled);
            const toggles: Outbound[] = rooms
              .broadcastTargets(roomId)
              .map((target) => ({ connectionId: target, message }));
            if (!message.enabled) return toggles;
            const access = rooms
              .livekitGrants(roomId)
              .map((grant) => accessOut(grant, roomId));
            return [...toggles, ...access];
          }
          case "game.end": {
            // The host closes the match: store the input log and queue
            // verification, then fan the end out and flip room.state to
            // "ended" (T30, docs/contracts/input-log.md).
            const { roomId } = rooms.end(connectionId, message);
            storeFinished();
            // `game.end` is client→relay only (docs/contracts/ws-messages.md);
            // the room learns it ended from the refreshed room.state.
            return snapshotOut(roomId);
          }
          case "hash": {
            // Compare this player's frame hash against the others'; a genuine
            // same-frame mismatch is broadcast as `desync` (T25, docs/03).
            const result = rooms.recordHash(connectionId, message);
            if (!result.mismatch) return [];
            log?.("desync", { room: result.roomId, frame: result.frame });
            return rooms.broadcastTargets(result.roomId).map((target) => ({
              connectionId: target,
              message: { t: "desync" as const, frame: result.frame },
            }));
          }
          case "input.request": {
            // A stalled player asks for the recorded inputs from `fromFrame`;
            // the relay resends them from the log so it can catch up (T31).
            const { frames } = rooms.resyncFrom(connectionId, message.fromFrame);
            return [
              {
                connectionId,
                message: { t: "input.resync", fromFrame: message.fromFrame },
                frames,
              },
            ];
          }
          case "viewer.snapshot": {
            // The host's live-join snapshot (T31): the viewers that waited for
            // it can start now. Those already watching need nothing (T74).
            const { roomId, waiting } = rooms.recordViewerSnapshot(connectionId, message);
            return waiting.flatMap((viewer) => {
              const state = rooms.viewerState(viewer);
              return state ? handshakeOut(viewer, state, roomId) : [];
            });
          }
          case "viewer.snapshot.request": {
            // A viewer could not load the snapshot it was given (T74).
            const state = rooms.admitViewer(connectionId);
            const roomId = rooms.roomIdOf(connectionId);
            if (!roomId) return [];
            return state ? handshakeOut(connectionId, state, roomId) : requestOut(roomId);
          }
          case "viewer.stats": {
            rooms.recordViewerStats(connectionId, message);
            return [];
          }
          case "state.snapshot": {
            // The host's recovery snapshot is fanned out to everyone else so
            // each desynced peer can fetch and load it (T25, docs/03).
            const { roomId, from } = rooms.snapshotForResync(connectionId);
            log?.("resync", { room: roomId, frame: message.frame, from });
            return rooms
              .broadcastTargets(roomId)
              .filter((target) => target !== connectionId)
              .map((target) => ({ connectionId: target, message }));
          }
          case "score.live": {
            // A seated player's live score (T32): the relay stamps the sender's
            // own slot (ignoring any client-supplied `player`) and fans it out
            // to every member, the sender included. Display only; the latest
            // per-slot value is also written into the input log's end.scores.
            const { roomId, from, score } = rooms.recordScore(connectionId, message);
            return rooms.broadcastTargets(roomId).map((target) => ({
              connectionId: target,
              message: {
                t: "score.live" as const,
                player: from,
                score,
                frame: message.frame,
              },
            }));
          }
          default:
            // chat is owned by a later task (T36).
            return errorOut(
              connectionId,
              "unsupported",
              `${message.t} is not handled yet`,
            );
        }
      } catch (error) {
        if (error instanceof RelayError) {
          return errorOut(connectionId, error.code, error.message);
        }
        if (error instanceof TokenError) {
          return errorOut(connectionId, error.code, error.message);
        }
        throw error;
      }
    },

    input(connectionId: string, bytes: Uint8Array): BinaryOutbound[] {
      // Best-effort recording; binary frames never elicit a JSON reply. Only an
      // authenticated packet (seated sender, playing room, `player` == its
      // slot) is fanned out, so a forged slot cannot reach peers or viewers.
      const { fanout } = rooms.recordInput(connectionId, bytes);
      return fanout.map((target) => ({ connectionId: target, binary: bytes }));
    },

    leave(connectionId: string): Outbound[] {
      const roomId = rooms.leave(connectionId);
      storeFinished();
      if (!roomId) return [];
      // Whoever is the host now still has to serve the waiting viewers.
      return [...departuresOut(roomId), ...snapshotOut(roomId), ...requestOut(roomId)];
    },
  };
}
