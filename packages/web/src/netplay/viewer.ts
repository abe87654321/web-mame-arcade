/**
 * Live viewer controller (T31). Unlike a player, a viewer runs no RTC mesh and
 * sends no inputs: it joins the relay as a viewer, receives the match handshake
 * (`viewer.state`), loads the host's live-join snapshot (or boots at the start),
 * then replays the relayed input stream through a frozen core a small, adaptive
 * buffer behind live (docs/04).
 *
 * The controller owns no clock of its own: the caller drives `tick(now)` per
 * animation frame, and only the inputs the relay recorded ever reach the core,
 * so the replay is deterministic (AGENTS.md determinism rule).
 */
import type { RoomState, ServerMessage, ViewerState } from "@wma/protocol";
import type { Core, FrameInputs } from "../core/types";
import { createPlayback, type Playback } from "./playback";
import { createRelayClient, type RelayClient } from "./relay-client";
import { createViewerReport } from "./viewer-report";
import { fetchRelaySnapshot } from "./snapshot-url";
import { createScoreboard, type ScoreRow } from "./scoreboard";
import type { WebSocketFactory } from "./types";
import type { VideoSubscriber } from "./video";

export type ViewerStatus =
  | "connecting"
  | "buffering"
  | "playing"
  | "ended"
  | "disconnected";

export interface ViewerPlayer {
  slot: number;
  name: string;
}

export interface ViewerDeps {
  /** The frozen core the app already booted (`netplay: true`). */
  core: Core;
  config: { relayUrl: string; token: string; room: string };
  socketFactory: WebSocketFactory;
  /** Wall clock for the buffer cadence. */
  now: () => number;
  /** Playback buffer in ms while inputs arrive in time (docs/04); default 33. */
  bufferMs?: number;
  /** Emulated frame duration in ms; default 1000/60. */
  frameMs?: number;
  /** Fetch a snapshot blob; default `fetch(url)` as an ArrayBuffer. */
  fetchSnapshot?: (blobUrl: string) => Promise<Uint8Array>;
  onStatus?: (status: ViewerStatus) => void;
  /**
   * Another match started in this room after the watched one ended (T57). It
   * needs a freshly booted core, so the caller has to open the page again.
   */
  onNewMatch?: () => void;
  onPlayers?: (players: ViewerPlayer[]) => void;
  /** Live per-slot scores on every change (T32); display only. */
  onScores?: (rows: ScoreRow[]) => void;
  /**
   * A/V subscriber (T41): when the host shares video the relay hands this
   * viewer LiveKit credentials and `onVideo` receives the remote stream (or
   * null when it ends/the host stops). Display-only.
   */
  video?: VideoSubscriber;
  onVideo?: (stream: MediaStream | null) => void;
  log?: (event: string, fields: Record<string, unknown>) => void;
  /** Version of the page, for the match's input log (T80). */
  version?: string;
}

export interface Viewer {
  /** Step this frame's due inputs; call once per animation frame. */
  tick(now: number): void;
  /** The next frame the viewer will step. */
  frame(): number;
  status(): ViewerStatus;
  players(): ViewerPlayer[];
  /** Latest live score per reported slot, ascending (T32). */
  scores(): ScoreRow[];
  close(): void;
}

/** Two frames, about what a stream's watcher waits for the picture (T79). */
const DEFAULT_BUFFER_MS = 33;
const DEFAULT_FRAME_MS = 1000 / 60;
const RETRY_MS = 1000;

export function createViewer(deps: ViewerDeps): Viewer {
  const bufferMs = deps.bufferMs ?? DEFAULT_BUFFER_MS;
  const frameMs = deps.frameMs ?? DEFAULT_FRAME_MS;
  const fetchSnapshot =
    deps.fetchSnapshot ??
    ((blobUrl: string) => fetchRelaySnapshot(deps.config.relayUrl, blobUrl));

  let status: ViewerStatus = "connecting";
  let players: ViewerPlayer[] = [];
  let playback: Playback | null = null;
  let watching = false;
  /** When to ask for another snapshot after one could not be loaded (T74). */
  let retryAt: number | null = null;
  let closed = false;
  /** Whether the core has stopped drawing frames a second time (T80). */
  let drawsOnce = false;
  /** Live per-slot scores fanned out by the relay (T32); display only. */
  const scoreboard = createScoreboard();
  // Binary frames that arrived before the playback existed: the relay sends the
  // viewer.state handshake and the catch-up frames back-to-back, but a snapshot
  // load is async, so without this buffer the whole catch-up would be dropped.
  const pending: Uint8Array[] = [];
  /** Players that left the match, and their first missing frame (T57). */
  const left = new Map<number, number>();

  function setStatus(next: ViewerStatus): void {
    if (status === next) return;
    status = next;
    deps.onStatus?.(next);
  }

  function startPlayback(startFrame: number): void {
    playback = createPlayback({
      players: players.map((player) => player.slot),
      startFrame,
      bufferMs,
      frameMs,
    });
    for (const [player, frame] of left) playback.leave(player, frame);
    for (const bytes of pending) playback.onBytes(bytes);
    pending.length = 0;
    setStatus("buffering");
  }

  function applyViewerState(message: ViewerState): void {
    // One handshake per match: a second one is for the next match (T57).
    if (watching) {
      deps.onNewMatch?.();
      return;
    }
    watching = true;
    players = message.players.map((player) => ({ ...player }));
    deps.onPlayers?.(players);
    if (playback) return; // already watching; a re-send is just a refresh
    const snapshot = message.snapshot;
    if (!snapshot) {
      startPlayback(message.startFrame);
      return;
    }
    void fetchSnapshot(snapshot.blobUrl)
      .then((bytes) => {
        if (closed) return;
        deps.core.load(bytes, snapshot.frame);
        startPlayback(snapshot.frame + 1);
        deps.log?.("viewer-snapshot", { frame: snapshot.frame });
      })
      .catch((error: unknown) => {
        // The host sends no snapshots on its own, so ask for another (T74).
        retryAt = deps.now() + RETRY_MS;
        deps.log?.("viewer-snapshot-error", { error: String(error) });
      });
  }

  function applyRoomState(message: RoomState): void {
    if (status === "ended" || status === "disconnected") return;
    if (message.status === "ended") setStatus("ended");
  }

  const client: RelayClient = createRelayClient({
    url: deps.config.relayUrl,
    join: { room: deps.config.room, role: "viewer", token: deps.config.token },
    socketFactory: deps.socketFactory,
    onMessage: (message: ServerMessage) => {
      switch (message.t) {
        case "viewer.state":
          applyViewerState(message);
          return;
        case "player.left":
          left.set(message.player, message.frame);
          playback?.leave(message.player, message.frame);
          return;
        case "room.state":
          applyRoomState(message);
          return;
        case "livekit.access":
          // The relay handed us LiveKit credentials for the host's A/V (T41).
          void deps.video?.start(message.url, message.token, (stream) =>
            deps.onVideo?.(stream),
          );
          return;
        case "video.set":
          if (!message.enabled) {
            deps.video?.stop();
            deps.onVideo?.(null);
          }
          return;
        case "score.live":
          // A player's live score fanned out by the relay (T32): display only.
          if (message.player === undefined) return;
          scoreboard.set(message.player, message.score);
          deps.onScores?.(scoreboard.rows());
          return;
        default:
          return;
      }
    },
    onBinary: (data) => {
      const bytes = new Uint8Array(data);
      if (playback) playback.onBytes(bytes);
      else pending.push(bytes);
    },
    onClose: () => {
      if (!closed) setStatus("disconnected");
    },
  });

  const report = createViewerReport({
    version: deps.version ?? "unknown",
    send: (stats) => client.send(stats),
  });

  function step(frame: number, inputs: FrameInputs): void {
    if (!drawsOnce && deps.core.debugInfo?.() !== "no-machine") {
      // As in solo-game.ts: a frame draws itself when it runs. The core would draw
      // it again on each refresh, which made a slow computer show fewer frames.
      // Silent stops that and the sound, so turn the sound back on.
      drawsOnce = true;
      deps.core.setSilent?.(true);
      deps.core.setMuted?.(false);
    }
    deps.core.step(frame, inputs);
  }

  return {
    tick(now: number): void {
      if (retryAt !== null && now >= retryAt) {
        retryAt = null;
        watching = false;
        client.send({ t: "viewer.snapshot.request" });
      }
      if (!playback) return;
      const first = playback.frame();
      const frames = playback.tick(now);
      const started = deps.now();
      for (let i = 0; i < frames.length; i++) step(first + i, frames[i]!);
      if (status === "playing") {
        report.tick(now, {
          steps: frames.length,
          busy: deps.now() - started,
          frame: Math.max(0, playback.frame() - 1),
          newest: Math.max(0, playback.newest()),
          stops: playback.stops(),
        });
      }
      if (frames.length > 0 && status === "buffering") setStatus("playing");
    },
    frame: () => playback?.frame() ?? 0,
    status: () => status,
    players: () => [...players],
    scores: () => scoreboard.rows(),
    close: () => {
      closed = true;
      client.close();
      deps.video?.stop();
      // The viewer owns the core on the watch route (like the play controller
      // does on play routes), so stop MAME/Emscripten with it.
      deps.core.destroy();
    },
  };
}
