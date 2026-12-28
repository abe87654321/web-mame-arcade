/**
 * Netplay match orchestrator (T24, lobby T27). Owns the session and the
 * lockstep loop and connects them to one `Core`:
 *
 * - `room.state` → the roster (slot/name/ready), our own slot and room status.
 *   The lowest-slot host may then call `start()` (the lobby "Start game"
 *   button) once every peer's data channel is open and every other player has
 *   toggled ready, which sends `game.start`. Starting is manual so the first
 *   player in a room does not lock out friends who join moments later.
 * - `player.ready` → the relay-stamped toggle; the lobby re-renders.
 * - `game.start` (fanned out by the relay) → every peer starts its lockstep at
 *   the agreed `startFrame`/`inputDelay`.
 * - lockstep packets go out over the data channels (`broadcast`) and the relay
 *   (`sendBinary`); inbound packets from either path feed `onBytes`.
 */
import {
  decodeInput,
  type PlayerPause,
  type RoomState,
  type StateSnapshot,
} from "@wma/protocol";
import type { Core } from "../core/types";
import { selectInputDelay, selectRollbackDelay } from "./delay";
import { createLockstep, type LocalInput, type LockstepDeps, type NetplayLoop } from "./lockstep";
import { createMetrics, type Metrics, type MetricsSnapshot } from "./metrics";
import { GAME_FRAME_MS } from "./pacer";
import type { PerfMeter, PerfSnapshot } from "./perf";
import { createRollback, type RollbackDegradeReason } from "./rollback";
import { createSession, type NetplaySession } from "./session";
import { createScoreboard, isSampleDue, type ScoreRow } from "./scoreboard";
import { fetchRelaySnapshot, uploadRelaySnapshot } from "./snapshot-url";
import type { NetplayConfig, RtcFactory, WebSocketFactory } from "./types";
import type { VideoPublisher } from "./video";
export type MatchStatus =
  | "connecting"
  | "waiting-for-peers"
  | "running"
  | "waiting"
  | "paused"
  /** We opened a room whose match is already running (T57). */
  | "match-started";

/** A player row in the lobby snapshot. */
export interface LobbyPlayer {
  slot: number;
  name: string;
  /** This slot is the room host (lowest occupied player slot). */
  host: boolean;
  /** This slot is us (`self`). */
  self: boolean;
  /** Our data channel to this slot is open (always true for our own slot). */
  connected: boolean;
  /** The player has toggled ready. */
  ready: boolean;
}

/** Everything the lobby view renders; emitted via `onLobby` on every change. */
export interface LobbyState {
  /**
   * Room lifecycle, `"started"` when the match runs without us (T57), or
   * `"disconnected"` after our relay socket closed.
   */
  roomStatus: RoomState["status"] | "started" | "disconnected";
  players: LobbyPlayer[];
  isHost: boolean;
  /** `start()` would succeed now: host, booted, peers connected, others ready. */
  canStart: boolean;
  /** The host is sharing A/V via LiveKit (T41). */
  video: boolean;
  /**
   * Why sharing did not work (T57): this server has no video service, or we
   * could not connect to it.
   */
  videoError?: "unavailable" | "failed";
  /** The match is collaboratively paused (T29): any player paused the room. */
  paused: boolean;
  /**
   * The players see different games and no snapshot has repaired it (T71). Goes
   * away once one does.
   */
  syncLost?: true;
}

/** Match identity the host announces with `game.set` (T30). */
export interface MatchGame {
  driver: string;
  coreHash: string;
  mameCommit: string;
  romHash: string;
  dips: Record<string, string | number>;
}

export interface MatchDeps {
  core: Core;
  config: NetplayConfig;
  socketFactory: WebSocketFactory;
  factory: RtcFactory;
  /**
   * Game identity for `game.set`/input logging (T30); when absent the match
   * runs without a relay input log (e.g. tests, or a room with no game).
   */
  game?: MatchGame;
  /** Milliseconds clock, passed through to the lockstep wait timer. */
  now: () => number;
  /** Local input delay D; by default sized from the lobby RTT (delay.ts). */
  inputDelay?: number;
  /**
   * Pace the match to this many ms per game frame (T55). The app always sets
   * it; without it the loop advances once per `tick`, i.e. at the display's
   * refresh rate, which is only useful for clock-free tests.
   */
  frameMs?: number;
  /** Use rollback instead of delay lockstep (T40, per-game catalogue flag). */
  rollback?: boolean;
  /** Rollback correctable-frame window, 2..8; defaults to 8 (T40). */
  rollbackWindow?: number;
  /** First frame to simulate; default 0. */
  startFrame?: number;
  onStatus?: (status: MatchStatus) => void;
  /** Lobby snapshot on every room.state / ready / peer / status change (T27). */
  onLobby?: (state: LobbyState) => void;
  /**
   * Live per-slot scores on every change (T32); display only. Emitted from our
   * own samples and from peers' `score.live`.
   */
  onScores?: (rows: ScoreRow[]) => void;
  /** Milliseconds between our own score samples; default 1000 (T32). */
  scoreIntervalMs?: number;
  /** Hash every this many frames; default 60 (T25, docs/03). */
  hashInterval?: number;
  /**
   * Escalate a persisting stall to a host `state.snapshot` after this many ms
   * (T29 mutual-stall recovery); default 6000.
   */
  stallEscalateMs?: number;
  /**
   * Publish a live-join snapshot for viewers every this many ms (T31);
   * default 5000. Host-only, wall-clock paced (never part of the emulation).
   */
  snapshotIntervalMs?: number;
  /**
   * Periodic connection metrics for the dev overlay (T28): per-peer
   * RTT/jitter/loss and the P2P-vs-relay tally. Telemetry only — the clock
   * never reaches `core.step`; emitted at most every `metricsIntervalMs`.
   */
  onMetrics?: (snapshot: MetricsSnapshot) => void;
  /** Minimum gap between metrics emissions, ms; default 250 (T28). */
  metricsIntervalMs?: number;
  /**
   * Optional DEV-only tick/rAF meter (T54). When absent, no timing wrapper is
   * installed and the emulation path is byte-identical to before.
   */
  perf?: PerfMeter;
  /** Periodic performance snapshot for the DEV overlay (T54). */
  onPerf?: (snapshot: PerfSnapshot) => void;
  /** Minimum gap between perf emissions, ms; default 1000 (T54). */
  perfIntervalMs?: number;
  /**
   * Upload a save state and return a fetchable URL (T25). Defaults to POSTing
   * to the relay's in-memory snapshot endpoint derived from `relayUrl`.
   */
  createSnapshot?: (state: Uint8Array) => Promise<string>;
  /** Fetch a snapshot blob by URL (T25). Defaults to `fetch(url)`. */
  fetchSnapshot?: (blobUrl: string) => Promise<Uint8Array>;
  /** Optional structured log sink for desync/resync events (T25). */
  log?: (event: string, fields: Record<string, unknown>) => void;
  /**
   * Deterministic scripted input for the e2e harness (T26). When present,
   * `tick` schedules `inputScript(ourSlot, scheduledFrame)` instead of the
   * wall-clock-sampled mask, so a frame's input never depends on tick timing.
   * Inert in production: only the e2e hook sets it.
   */
  inputScript?: (slot: number, frame: number) => number;
  /**
   * Host-side A/V publisher (T41): started when this client is the host and the
   * relay hands it LiveKit credentials, stopped on `video.set{enabled:false}`.
   */
  video?: VideoPublisher;
}

export interface NetplayMatch {
  /**
   * One animation tick with this browser's own input mask, or a function that
   * gives it for each frame about to be sent; no-op before start.
   */
  tick(localMask: LocalInput): void;
  /** Next frame to simulate, or `startFrame` before the match starts. */
  frame(): number;
  status(): MatchStatus;
  /** True when this client is the lowest-slot host of the room. */
  isHost(): boolean;
  /** True when `start()` would succeed (host, booted, peers connected + ready). */
  canStart(): boolean;
  /** Host starts the game; false when not host/not ready/already started. */
  start(): boolean;
  /** Toggle our own lobby ready flag; false when we are not a seated player. */
  setReady(ready: boolean): boolean;
  /**
   * Toggle this client's collaborative pause (T29); false when the match has
   * not started. The relay aggregates it with other players' pauses.
   */
  setPaused(paused: boolean): boolean;
  /** Host toggles the LiveKit A/V fallback; false for a non-host (T41). */
  setVideo(enabled: boolean): boolean;
  /** The current lobby snapshot. */
  lobby(): LobbyState;
  /** The current connection metrics, or null before the match starts (T28). */
  metrics(): MetricsSnapshot | null;
  /** The latest tick/rAF performance snapshot, or null without a meter (T54). */
  perfSnapshot(): PerfSnapshot | null;
  /** Latest live score per reported slot, ascending (T32). */
  scores(): ScoreRow[];
  /** The underlying session (exposed for the play page / status UI). */
  session(): NetplaySession;
  close(): void;
}

interface RosterEntry {
  slot: number;
  name: string;
  ready: boolean;
}

const DEFAULT_SNAPSHOT_INTERVAL_MS = 5000;
/** Minimum gap between `input.request` resends while stalled (T31). */
const RESYNC_INTERVAL_MS = 1000;
/** Desyncs reported for this long without a repair mean it is not coming (T71). */
const SYNC_LOST_MS = 5000;
/** A desync this long after the last one is a new problem (T71). */
const DESYNC_GAP_MS = 10_000;
/** Minimum gap between dev-overlay metrics emissions (T28). */
const DEFAULT_METRICS_INTERVAL_MS = 250;
/** Minimum gap between DEV perf emissions (T54). */
const DEFAULT_PERF_INTERVAL_MS = 1000;
/** Milliseconds between a player's own live-score samples (T32). */
const DEFAULT_SCORE_INTERVAL_MS = 1000;
/** How often a running rollback match refreshes its peers' RTT (T55). */
const PEER_LAG_INTERVAL_MS = 1000;
/** Input packets held for a loop that has not started yet (T55). */
const MAX_EARLY_PACKETS = 1024;
/**
 * How long a non-host waits for the host's boot snapshot before starting from
 * its own frozen state (T53, fail-open). The relay is local/LAN in practice, so
 * a healthy match never reaches this.
 */
const BOOT_SYNC_TIMEOUT_MS = 10_000;

/**
 * Wrap a core so its hot methods feed the T54 meter. Behaviour is unchanged:
 * every method delegates with the same arguments and returns the same value.
 * Only built when a DEV meter is supplied; a production match calls the core
 * directly.
 */
function createTimedCore(core: Core, perf: PerfMeter): Core {
  const timed: Core = {
    load: ((state?: Uint8Array, frame?: number) => {
      if (state === undefined) return core.load();
      return perf.measure("load", () => core.load(state, frame!));
    }) as Core["load"],
    step: (frame, inputs) =>
      perf.measure("step", () => core.step(frame, inputs)),
    save: () => perf.measure("save", () => core.save()),
    hash: () => perf.measure("hash", () => core.hash()),
    readScore: (slot) => core.readScore(slot),
    reset: () => core.reset(),
    destroy: () => core.destroy(),
  };
  if (core.setSilent) {
    timed.setSilent = (on) =>
      perf.measure("render", () => core.setSilent!(on));
  }
  if (core.renderNow) {
    timed.renderNow = () => perf.measure("render", () => core.renderNow!());
  }
  return timed;
}

export function createMatch(deps: MatchDeps): NetplayMatch {
  const startFrame = deps.startFrame ?? 0;
  const snapshotIntervalMs = deps.snapshotIntervalMs ?? DEFAULT_SNAPSHOT_INTERVAL_MS;
  const metricsIntervalMs = deps.metricsIntervalMs ?? DEFAULT_METRICS_INTERVAL_MS;
  const scoreIntervalMs = deps.scoreIntervalMs ?? DEFAULT_SCORE_INTERVAL_MS;
  const log = deps.log;
  const inputScript = deps.inputScript;
  const perf = deps.perf;
  const perfIntervalMs = deps.perfIntervalMs ?? DEFAULT_PERF_INTERVAL_MS;
  /** Timed only in DEV; otherwise the exact core object the caller passed. */
  const core = perf ? createTimedCore(deps.core, perf) : deps.core;
  const createSnapshot =
    deps.createSnapshot ??
    ((state: Uint8Array) =>
      uploadRelaySnapshot(deps.config.relayUrl, deps.config.room, state));
  const fetchSnapshot =
    deps.fetchSnapshot ??
    ((blobUrl: string) => fetchRelaySnapshot(deps.config.relayUrl, blobUrl));

  let lockstep: NetplayLoop | null = null;
  let coreReady = false;
  let closed = false;
  let disconnected = false;
  let status: MatchStatus = "connecting";
  let self: number | null = null;
  let roomStatus: RoomState["status"] = "waiting";
  let pendingStart: { startFrame: number; inputDelay: number } | null = null;
  /**
   * T53 deterministic start barrier: the host saves its frozen boot state and
   * broadcasts it as `state.snapshot {frame: startFrame}`. Non-hosts wait for
   * it before creating their lockstep, so every peer starts from identical
   * bytes even if the core's boot state is not bit-reproducible across tabs.
   */
  let bootState: Uint8Array | null = null;
  let bootSnapshotPublished = false;
  /** Set on a non-host between `game.start` and the boot snapshot (or timeout). */
  let awaitingBoot: {
    startFrame: number;
    inputDelay: number;
    deadline: number;
  } | null = null;
  /** A boot snapshot that arrived before this peer's core was ready (T53). */
  let pendingBoot: StateSnapshot | null = null;
  let startSent = false;
  let gameSetSent = false;
  /** The room has a game, so the relay keeps an input log (T30). */
  let roomGame = false;
  /** Whether the host is sharing A/V (T41); mirrors the relay's `video.set`. */
  let videoEnabled = false;
  let videoError: LobbyState["videoError"];
  /** Last wall-clock live-join snapshot; null until the cadence is armed (T31). */
  let lastViewerSnapshotAt: number | null = null;
  let viewerSnapshotInFlight = false;
  /** Last time we asked the relay to resend inputs after a stall (T31). */
  let lastResyncAt = 0;
  /** Connection telemetry, armed with the lockstep (T28). */
  let metrics: Metrics | null = null;
  let lastMetricsAt: number | null = null;
  /** Last DEV perf emission, used to throttle the overlay (T54). */
  let lastPerfAt: number | null = null;
  /** Per-peer lobby RTT (ms) measured for the adaptive input delay (T29). */
  let measuredRtts: Record<number, number> = {};
  /** One-way delay per peer in ms while playing, for the rollback sync (T55). */
  let peerLagMs: Record<number, number> = {};
  let lastPeerLagAt: number | null = null;
  /**
   * Inputs that arrived before our loop existed, keyed by player and newest
   * frame. The host starts while we still fetch its boot state; dropping its
   * first frames cost a 2 s stall and a resend at every start (T55).
   */
  const earlyInputs = new Map<string, Uint8Array>();
  /** Our own pause intent (tab hidden), and the relay's aggregate (T29). */
  let localPaused = false;
  let relayPaused = false;
  /** The effective pause: either our own intent or another player's. */
  let paused = false;
  /** Highest snapshot frame applied, so an out-of-order fetch cannot rewind us (T29). */
  let lastAppliedSnapshotFrame = -1;
  /** Live per-slot scores (T32); cleared on a fresh match. */
  const scoreboard = createScoreboard();
  /** Last wall-clock score sample; null until the cadence is armed (T32). */
  let lastScoreAt: number | null = null;
  const roster: RosterEntry[] = [];
  /** Players that left the running match, and their first missing frame (T57). */
  const left = new Map<number, number>();
  let recoverySnapshotInFlight = false;
  /** The unrepaired desyncs so far: when the first and the last arrived (T71). */
  let desyncs: { first: number; last: number } | null = null;
  let syncLost = false;

  function setStatus(next: MatchStatus): void {
    if (status === next) return;
    status = next;
    deps.onStatus?.(next);
    emitLobby();
  }

  function setSyncLost(next: boolean): void {
    if (!next) desyncs = null;
    if (syncLost === next) return;
    syncLost = next;
    emitLobby();
  }

  /**
   * Every player hears each desync, so a guest too can tell that the host's
   * snapshot never came (T71).
   */
  function noteDesync(): void {
    const now = deps.now();
    if (!desyncs || now - desyncs.last > DESYNC_GAP_MS) desyncs = { first: now, last: now };
    desyncs.last = now;
    if (now - desyncs.first >= SYNC_LOST_MS) setSyncLost(true);
  }

  /** The relay logs this match; also true for a guest who became the host (T57). */
  function logged(): boolean {
    return gameSetSent || roomGame;
  }

  function hostSlot(): number | null {
    if (roster.length > 0) return Math.min(...roster.map((p) => p.slot));
    return self;
  }

  function isHost(): boolean {
    const host = hostSlot();
    return self !== null && host !== null && self === host;
  }

  /** Our channel to `slot` is usable; our own slot is always connected. */
  function connected(slot: number): boolean {
    if (slot === self) return self !== null;
    return session.peerOpen(slot);
  }

  function othersReady(): boolean {
    return roster
      .filter((p) => p.slot !== self)
      .every((p) => connected(p.slot) && p.ready);
  }

  function canStart(): boolean {
    return (
      !closed &&
      !disconnected &&
      !startSent &&
      !lockstep &&
      coreReady &&
      self !== null &&
      isHost() &&
      othersReady()
    );
  }

  /**
   * The host announces the game + DIPs once, before the match starts, so the
   * relay can fill `room.state` and open an input log (T30). Non-hosts and
   * rooms without a configured game skip it.
   */
  function maybeSetGame(): void {
    if (
      gameSetSent ||
      !deps.game ||
      closed ||
      disconnected ||
      self === null ||
      !coreReady ||
      roomStatus !== "waiting" ||
      !isHost()
    ) {
      return;
    }
    if (
      session.send({
        t: "game.set",
        driver: deps.game.driver,
        coreHash: deps.game.coreHash,
        mameCommit: deps.game.mameCommit,
        romHash: deps.game.romHash,
        dips: deps.game.dips,
      })
    ) {
      gameSetSent = true;
    }
  }

  /**
   * Recompute the effective pause (our own intent OR the relay's aggregate of
   * other players) and drive the lockstep + status from it (T29). Pausing only
   * gates `core.step`; it never enters the emulation path.
   */
  function applyPause(): void {
    const next = localPaused || relayPaused;
    if (next === paused) return;
    paused = next;
    if (paused) {
      lockstep?.pause();
      if (lockstep) setStatus("paused");
    } else {
      lockstep?.resume();
      if (lockstep) setStatus("running");
    }
    emitLobby();
  }

  /**
   * Measure the lobby RTT to every peer once, while hosting before the start,
   * to size the adaptive input delay (T29). Best-effort: a missing/failed stat
   * leaves the delay at its floor.
   */
  function measurePeers(): void {
    if (
      closed ||
      disconnected ||
      self === null ||
      !isHost() ||
      startSent ||
      lockstep
    ) {
      return;
    }
    void session
      .peerRtts()
      .then((rtts) => {
        measuredRtts = rtts;
      })
      .catch(() => {
        // Telemetry only; a failed getStats must not disturb the lobby.
      });
  }

  function lobby(): LobbyState {
    const host = hostSlot();
    return {
      roomStatus: disconnected
        ? "disconnected"
        : status === "match-started"
          ? "started"
          : roomStatus,
      isHost: isHost(),
      canStart: canStart(),
      video: videoEnabled,
      ...(videoError ? { videoError } : {}),
      paused,
      ...(syncLost ? { syncLost } : {}),
      players: roster.map((p) => ({
        slot: p.slot,
        name: p.name,
        host: p.slot === host,
        self: p.slot === self,
        connected: connected(p.slot),
        ready: p.ready,
      })),
    };
  }

  function emitLobby(): void {
    deps.onLobby?.(lobby());
  }

  function startLockstep(frame: number, delay: number): void {
    // Never step before the core has booted: frame 0 must be the same machine
    // state on every peer (AGENTS.md determinism rule).
    if (lockstep || closed || self === null || !coreReady) return;
    // A fresh match starts unpaused as far as the relay is concerned. Our own
    // `localPaused` persists across the lobby→play boundary: a tab hidden
    // before the start must still pause the room once it begins (T29).
    paused = false;
    relayPaused = false;
    lastAppliedSnapshotFrame = -1;
    setSyncLost(false);
    // A fresh match starts with no live scores (T32).
    scoreboard.clear();
    lastScoreAt = null;
    // Someone may have left while we waited for the boot state: they still
    // played the first frames on the peers that started before us (T57).
    const players = [...new Set([self, ...roster.map((p) => p.slot), ...left.keys()])];
    players.sort((a, b) => a - b);
    const loopDeps: LockstepDeps = {
      core,
      mySlot: self,
      players,
      inputDelay: delay,
      startFrame: frame,
      sendInput: (packet) => {
        const send = (): void => {
          const buffer = packet.buffer as ArrayBuffer;
          session.broadcast(buffer);
          session.sendBinary(buffer);
        };
        if (perf) perf.measure("send", send);
        else send();
      },
      now: deps.now,
      ...(deps.frameMs !== undefined ? { frameMs: deps.frameMs } : {}),
      peerLagFrames: (slot) => {
        const lag = peerLagMs[slot];
        return lag === undefined ? null : lag / (deps.frameMs ?? GAME_FRAME_MS);
      },
      onStatus: setStatus,
      hash: () => core.hash(),
      ...(deps.hashInterval !== undefined ? { hashInterval: deps.hashInterval } : {}),
      ...(deps.stallEscalateMs !== undefined
        ? { stallEscalateMs: deps.stallEscalateMs }
        : {}),
      onHash: (frame, crc32) => {
        // Relay-ward only: it compares per frame across players and broadcasts
        // `desync` on a genuine mismatch (T25, docs/03).
        session.send({ t: "hash", frame, crc32 });
      },
      onStall: (frame) => {
        // A late input past the 8-frame redundancy window would stall forever;
        // ask the relay to resend the recorded inputs from here (T31 recovery).
        if (deps.now() - lastResyncAt < RESYNC_INTERVAL_MS) return;
        requestInputs(frame);
      },
      onStallEscalate: (frame) => {
        // Mutual-stall recovery (T29): a resend never arrived, so both peers are
        // stuck on `frame`. The host falls back to a full snapshot at its last
        // stepped frame so everyone resynchronizes from one authority. Never
        // escalate an intentional pause.
        if (paused) return;
        log?.("stall-escalate", { frame });
        sendRecoverySnapshot("stall-escalate");
      },
    };
    if (deps.rollback) {
      try {
        lockstep = createRollback({
          ...loopDeps,
          core,
          ...(deps.rollbackWindow !== undefined
            ? { window: deps.rollbackWindow }
            : {}),
          onDegrade: (reason: RollbackDegradeReason) =>
            log?.("rollback-degraded", { reason }),
        });
      } catch (error) {
        log?.("rollback-unavailable", { error: String(error) });
      }
    }
    lockstep ??= createLockstep(loopDeps);
    for (const bytes of earlyInputs.values()) lockstep.onBytes(bytes);
    earlyInputs.clear();
    for (const [player, from] of left) lockstep.leave(player, from);
    lastPeerLagAt = null;
    metrics = createMetrics({ mySlot: self, players, now: deps.now });
    lastMetricsAt = null;
    // T53: the host pins every peer to the state it froze at. Publishing is
    // fire-and-forget; a failure is fail-open (peers time out and use their
    // own boot state, and T25/T29 recovery still applies).
    if (isHost() && bootState && !bootSnapshotPublished) {
      bootSnapshotPublished = true;
      const boot = bootState;
      bootState = null;
      void createSnapshot(boot)
        .then((blobUrl) => {
          session.send({
            t: "state.snapshot",
            frame,
            blobUrl,
          });
          log?.("boot-snapshot-sent", { frame });
        })
        .catch((error) =>
          log?.("boot-sync-error", { frame, error: String(error) }),
        );
    }
    if (localPaused) {
      // The tab was hidden before the start: hold the fresh lockstep paused and
      // tell the relay, so the throttled tab does not stall the other peers.
      lockstep.pause();
      setStatus("paused");
      session.send({ t: "player.pause", paused: true });
    } else {
      setStatus("running");
    }
  }

  /**
   * Host-only recovery (T25 desync / T29 mutual-stall escalation): publish a
   * state as `state.snapshot` and restart from it together with everyone else.
   * It is labelled with the frame it belongs to on this machine, not with the
   * relay's (older, latency-delayed) frame.
   */
  function sendRecoverySnapshot(reason: string): void {
    if (!isHost() || !lockstep || recoverySnapshotInFlight) return;
    const active = lockstep;
    const point = snapshotPoint();
    if (!point) return;
    const { frame, state } = point;
    recoverySnapshotInFlight = true;
    void createSnapshot(state)
      .then((blobUrl) => {
        if (closed) return;
        session.send({ t: "state.snapshot", frame, blobUrl });
        // Our machine ran on during the upload, so it must go back as well:
        // restarting only the frame counter paired a later state with `frame`,
        // and the next rollback spread that to every peer again (T57).
        core.load(state, frame);
        active.resync(frame, state);
        requestInputs(frame + 1);
        setSyncLost(false);
        log?.("resync-sent", { frame, reason });
      })
      .catch((error) => {
        log?.("resync-error", { frame, error: String(error) });
        // Everyone waits for this snapshot, so there is no need to wait and see.
        if (reason === "desync" && !closed) setSyncLost(true);
      })
      .finally(() => {
        recoverySnapshotInFlight = false;
      });
  }

  /** The newest final state of the running match, or null (T57). */
  function snapshotPoint(): { frame: number; state: Uint8Array } | null {
    if (!lockstep) return null;
    let point: { frame: number; state: Uint8Array } | null;
    if (lockstep.finalState) {
      point = lockstep.finalState();
    } else {
      const frame = lockstep.frame() - 1;
      try {
        point = frame < 0 ? null : { frame, state: core.save() };
      } catch (error) {
        log?.("snapshot-error", { frame, error: String(error) });
        return null;
      }
    }
    return point && point.frame >= 0 ? point : null;
  }

  /** Ask the relay to resend everyone's recorded inputs from `frame` (T31). */
  function requestInputs(frame: number): void {
    lastResyncAt = deps.now();
    session.send({ t: "input.request", fromFrame: frame });
    log?.("resync-request", { frame });
  }

  /** Refresh the peers' one-way delay for the rollback sync (T55). */
  function maybeMeasureLag(now: number): void {
    if (!deps.rollback) return;
    if (lastPeerLagAt !== null && now - lastPeerLagAt < PEER_LAG_INTERVAL_MS) return;
    lastPeerLagAt = now;
    void session
      .peerRtts()
      .then((rtts) => {
        peerLagMs = Object.fromEntries(
          Object.entries(rtts).map(([slot, rtt]) => [slot, rtt / 2]),
        );
      })
      .catch(() => {
        // Without an RTT the loop just skips the correction.
      });
  }

  /** Hold an input packet until our loop starts (T55). */
  function holdEarlyInput(bytes: Uint8Array): void {
    if (closed) return;
    try {
      const packet = decodeInput(bytes);
      const key = `${packet.player}:${packet.firstFrame + packet.inputs.length - 1}`;
      if (earlyInputs.size < MAX_EARLY_PACKETS) earlyInputs.set(key, bytes);
    } catch {
      // Malformed packets are dropped, as in the loop itself.
    }
  }

  /** Emit a throttled metrics snapshot for the dev overlay (T28). */
  function emitMetrics(now: number): void {
    if (!metrics || !deps.onMetrics) return;
    if (lastMetricsAt !== null && now - lastMetricsAt < metricsIntervalMs) return;
    lastMetricsAt = now;
    try {
      deps.onMetrics({
        ...metrics.snapshot(lockstep ? lockstep.frame() : 0),
        ...(lockstep
          ? { inputLeadFrames: lockstep.scheduledFrame() - lockstep.frame() }
          : {}),
      });
    } catch {
      // Telemetry must never break the animation loop: a dev-overlay render
      // error is swallowed here rather than unwinding through `tick`.
    }
  }

  /** Emit a throttled tick/rAF snapshot for the dev overlay (T54). */
  function emitPerf(now: number): void {
    if (!perf || !deps.onPerf) return;
    if (lastPerfAt !== null && now - lastPerfAt < perfIntervalMs) return;
    lastPerfAt = now;
    try {
      deps.onPerf(perf.snapshot());
    } catch {
      // Telemetry must never break the animation loop.
    }
  }

  /**
   * Apply the host's boot state (T53), then open the gate. `state.snapshot`
   * normally means "resume at frame + 1"; for the boot state the host saved
   * *before* stepping `startFrame`, so resume at `startFrame - 1` (the
   * 0xffffffff wrap already used for rollback boot states, T40).
   */
  function applyBootSnapshot(message: StateSnapshot): void {
    const waiting = awaitingBoot;
    if (!waiting) return;
    void fetchSnapshot(message.blobUrl)
      .then((bytes) => {
        // A timeout may have opened the gate while the fetch was in flight.
        if (!awaitingBoot) return;
        core.load(bytes, waiting.startFrame - 1);
        awaitingBoot = null;
        pendingBoot = null;
        pendingStart = null;
        lastAppliedSnapshotFrame = message.frame;
        log?.("boot-snapshot-applied", { frame: message.frame });
        startLockstep(waiting.startFrame, waiting.inputDelay);
      })
      .catch((error) =>
        log?.("boot-sync-error", {
          frame: message.frame,
          error: String(error),
        }),
      );
  }

  function maybeStartPending(): void {
    if (!pendingStart || self === null || !coreReady) return;
    // The host starts immediately and publishes its frozen boot state.
    if (isHost()) {
      const { startFrame: frame, inputDelay: delay } = pendingStart;
      pendingStart = null;
      // We may have become the host because the old one left before its boot
      // state arrived (T57).
      awaitingBoot = null;
      startLockstep(frame, delay);
      return;
    }
    // A non-host waits for the host's boot snapshot so both peers start from
    // identical bytes (T53). If it never arrives, `tick` fails open.
    if (!awaitingBoot) {
      awaitingBoot = {
        startFrame: pendingStart.startFrame,
        inputDelay: pendingStart.inputDelay,
        deadline: deps.now() + BOOT_SYNC_TIMEOUT_MS,
      };
      log?.("boot-snapshot-wait", { frame: pendingStart.startFrame });
    }
    const boot = pendingBoot;
    pendingBoot = null;
    if (boot) applyBootSnapshot(boot);
  }

  /**
   * Publish the host's live-join snapshot for viewers (T31). Host-only, once
   * per `snapshotIntervalMs`, while a logged match is running. Wall-clock paced
   * (it never touches the emulation), one in flight at a time. Non-hosts and
   * rooms without `game.set` skip it (the relay has no live-join log to match).
   */
  function maybeViewerSnapshot(now: number): void {
    if (
      viewerSnapshotInFlight ||
      !lockstep ||
      closed ||
      disconnected ||
      self === null ||
      !logged() ||
      !isHost()
    ) {
      return;
    }
    if (lockstep.frame() <= 0) return;
    if (lastViewerSnapshotAt === null) {
      lastViewerSnapshotAt = now; // arm the cadence; publish after one interval
      return;
    }
    if (now - lastViewerSnapshotAt < snapshotIntervalMs) return;
    lastViewerSnapshotAt = now;
    const point = snapshotPoint();
    if (!point) return;
    const { frame, state } = point;
    viewerSnapshotInFlight = true;
    void createSnapshot(state)
      .then((blobUrl) => {
        session.send({ t: "viewer.snapshot", frame, blobUrl });
        log?.("viewer-snapshot", { frame });
      })
      .catch((error: unknown) =>
        log?.("viewer-snapshot-error", { frame, error: String(error) }),
      )
      .finally(() => {
        viewerSnapshotInFlight = false;
      });
  }

  /**
   * Sample our own slot's live score at most once per `scoreIntervalMs` and
   * send `score.live` (T32). Display only: reading memory never mutates the
   * machine and the wall clock only paces the message, never `core.step`. A
   * core without the scoremap (stock build / T32b pending) throws
   * `CoreCapabilityError`, which is swallowed. Only logged matches report.
   */
  function maybeSampleScore(now: number): void {
    if (
      !lockstep ||
      closed ||
      disconnected ||
      self === null ||
      !logged() ||
      roomStatus !== "playing" ||
      paused ||
      !isSampleDue(now, lastScoreAt, scoreIntervalMs)
    ) {
      return;
    }
    const frame = lockstep.frame() - 1;
    // Nothing stepped yet (the lockstep is still waiting on the first frame's
    // inputs): do not arm the cadence, so the first eligible sample is not lost.
    if (frame < 0) return;
    lastScoreAt = now;
    let score: number;
    try {
      score = core.readScore(self);
    } catch {
      return;
    }
    if (!Number.isFinite(score)) return;
    if (session.send({ t: "score.live", score, frame })) {
      scoreboard.set(self, score);
      deps.onScores?.(scoreboard.rows());
    }
  }

  const session = createSession({
    config: deps.config,
    socketFactory: deps.socketFactory,
    factory: deps.factory,
    onRoomState: (message) => {
      self = message.self;
      roomStatus = message.status;
      roomGame = message.game !== null;
      roster.splice(
        0,
        roster.length,
        ...message.players.map((p) => ({ slot: p.slot, name: p.name, ready: p.ready })),
      );
      if (!lockstep) setStatus("waiting-for-peers");
      maybeSetGame();
      measurePeers();
      maybeStartPending();
      emitLobby();
    },
    onPlayerReady: (message) => {
      // Apply the toggle optimistically so the lobby reacts immediately; the
      // relay's follow-up room.state is authoritative and re-syncs the roster.
      if (message.player !== undefined) {
        const entry = roster.find((p) => p.slot === message.player);
        if (entry) entry.ready = message.ready;
      }
      emitLobby();
    },
    onPlayerPause: (message: PlayerPause) => {
      // The relay's aggregate: pause/resume our lockstep to match the room
      // (T29). Our own intent is tracked separately so a peer's resume cannot
      // unpause us while our tab is still hidden (applyPause ORs the two).
      relayPaused = message.paused;
      applyPause();
    },
    onPlayerLeft: (message) => {
      // Everyone gets the same frame from the relay, so everyone still plays
      // the same game without this player (T57).
      left.set(message.player, message.frame);
      lockstep?.leave(message.player, message.frame);
      log?.("player-left", { player: message.player, frame: message.frame });
    },
    onRelayError: (message) => {
      if (message.code === "match_started") {
        setStatus("match-started");
      } else if (message.code === "unsupported") {
        // The only optional relay feature we ask for is video sharing.
        videoError = "unavailable";
        emitLobby();
      }
      log?.("relay-error", { code: message.code, message: message.message });
    },
    onScoreLive: (message) => {
      // A peer's (or the relay's echo of our own) live score (T32): display only.
      if (message.player === undefined) return;
      scoreboard.set(message.player, message.score);
      deps.onScores?.(scoreboard.rows());
    },
    onGameStart: (message) => {
      left.clear();
      // A start can outrace the first `room.state` or the core boot; hold it
      // until we know our slot and can step.
      if (self === null || !coreReady) {
        pendingStart = { startFrame: message.startFrame, inputDelay: message.inputDelay };
        return;
      }
      // The host starts immediately; every other peer waits for the host's
      // boot snapshot before opening the gate (T53 deterministic start).
      if (isHost()) {
        startLockstep(message.startFrame, message.inputDelay);
        return;
      }
      pendingStart = { startFrame: message.startFrame, inputDelay: message.inputDelay };
      awaitingBoot = {
        startFrame: message.startFrame,
        inputDelay: message.inputDelay,
        deadline: deps.now() + BOOT_SYNC_TIMEOUT_MS,
      };
      log?.("boot-snapshot-wait", { frame: message.startFrame });
    },
    onInput: (bytes, source) => {
      if (metrics) {
        try {
          const packet = decodeInput(bytes);
          metrics.onPeerPacket(
            packet.player,
            {
              ...packet,
              endFrame: packet.firstFrame + packet.inputs.length - 1,
            },
            source,
            deps.now(),
          );
        } catch {
          // Malformed/foreign packets are dropped by the lockstep too.
        }
      }
      if (lockstep) lockstep.onBytes(bytes);
      else holdEarlyInput(bytes);
    },
    onDesync: (message) => {
      if (lockstep) noteDesync();
      // Only the host can answer; peers wait for its snapshot (docs/03). The
      // snapshot must be labelled with the host's *current* position at save
      // time, not the (older, latency-delayed) frame the relay flagged: the
      // host keeps ticking between sending a hash and hearing `desync`.
      if (!isHost() || !lockstep) return;
      log?.("desync", { frame: message.frame });
      sendRecoverySnapshot("desync");
    },
    onStateSnapshot: (message) => {
      // T53: the host's start snapshot is labelled with `startFrame` and was
      // saved before that frame stepped, so it is loaded from `startFrame - 1`.
      if (
        awaitingBoot &&
        pendingStart &&
        message.frame === pendingStart.startFrame
      ) {
        if (self === null || !coreReady) {
          pendingBoot = message;
          return;
        }
        applyBootSnapshot(message);
        return;
      }
      void fetchSnapshot(message.blobUrl)
        .then((bytes) => {
          // Snapshots can be in flight at once (desync + escalation intervals);
          // a slower fetch of an older frame must not clobber a newer state.
          if (message.frame <= lastAppliedSnapshotFrame) {
            log?.("resync-stale", { frame: message.frame, applied: lastAppliedSnapshotFrame });
            return;
          }
          core.load(bytes, message.frame);
          lockstep?.resync(message.frame, bytes);
          // Going back dropped the others' inputs since this frame (T57).
          if (lockstep) requestInputs(message.frame + 1);
          lastAppliedSnapshotFrame = message.frame;
          setSyncLost(false);
          log?.("resync-applied", { frame: message.frame });
        })
        .catch((error) => log?.("resync-error", { frame: message.frame, error: String(error) }));
    },
    onVideoSet: (message) => {
      // The relay fanned out the host's A/V toggle (T41). Reflect it in the
      // lobby; if it was turned off, stop our publisher if we were the host.
      videoEnabled = message.enabled;
      if (!message.enabled) deps.video?.stop();
      emitLobby();
    },
    onLivekitAccess: (message) => {
      // Credentials are per member; only the host publishes canvas + audio.
      if (isHost() && deps.video) {
        void deps.video.start(message.url, message.token).then((sharing) => {
          if (sharing !== false || closed) return;
          videoError = "failed";
          session.send({ t: "video.set", enabled: false });
          emitLobby();
        });
      }
    },
    // A start may have arrived while the core/channel was still coming up.
    onChannelOpen: () => {
      maybeSetGame();
      measurePeers();
      maybeStartPending();
      emitLobby();
    },
    onPeersChanged: () => emitLobby(),
    onClose: () => {
      disconnected = true;
      emitLobby();
    },
  });

  void core
    .load()
    .then(() => {
      coreReady = true;
      maybeSetGame();
      maybeStartPending();
      emitLobby();
    })
    .catch(() => {
      // A boot failure is surfaced by the play page's own load handling.
    });

  function tickLockstep(localMask: LocalInput): void {
    if (!lockstep) {
      // T53 fail-open: a missing/failed boot snapshot must not wedge the
      // lobby forever. Start from this peer's own frozen state and let the
      // normal resync path handle a resulting desync.
      if (awaitingBoot && deps.now() >= awaitingBoot.deadline) {
        const { startFrame: frame, inputDelay: delay } = awaitingBoot;
        awaitingBoot = null;
        pendingBoot = null;
        pendingStart = null;
        log?.("boot-sync-timeout", { frame });
        startLockstep(frame, delay);
      }
      return;
    }
    const now = deps.now();
    const firstUnscheduled = lockstep.scheduledFrame();
    // The e2e harness (T26) supplies a deterministic per-slot mask keyed on
    // the frame being scheduled, so the input a frame receives is independent
    // of when this animation tick fired.
    if (inputScript && self !== null) {
      const slot = self;
      lockstep.tick((frame) => inputScript(slot, frame));
    } else {
      lockstep.tick(localMask);
    }
    // Record when our own frames were scheduled so a later peer ack yields RTT.
    // A paced tick may schedule none, one or two.
    for (let f = firstUnscheduled; f < lockstep.scheduledFrame(); f++) {
      metrics?.noteLocalFrame(f, now);
    }
    maybeMeasureLag(now);
    maybeViewerSnapshot(now);
    maybeSampleScore(now);
    emitMetrics(now);
  }

  return {
    tick: (localMask) => {
      // One rAF arrival and one whole-tick sample (T54); the inner parts are
      // recorded by the timed core/send wrappers. Emit after the tick closes
      // so the snapshot includes this tick.
      perf?.noteRaf();
      if (perf) perf.measure("tick", () => tickLockstep(localMask));
      else tickLockstep(localMask);
      emitPerf(deps.now());
    },
    frame: () => (lockstep ? lockstep.frame() : startFrame),
    status: () => status,
    isHost,
    canStart,
    start: () => {
      if (!canStart()) return false;
      // The host sizes D from the lobby RTTs it measured (T29); an explicit
      // `deps.inputDelay` (tests/e2e) overrides it. Every peer steps the agreed
      // value carried by `game.start`, so this stays deterministic.
      const rtts = Object.values(measuredRtts);
      const delay =
        deps.inputDelay ??
        (deps.rollback ? selectRollbackDelay(rtts) : selectInputDelay(rtts));
      // T53: capture the frozen boot state before any peer may step. The host
      // broadcasts it right after `game.start` so every peer starts from the
      // same bytes. A driver that cannot save falls back to no barrier.
      bootState = null;
      bootSnapshotPublished = false;
      try {
        bootState = deps.core.save();
      } catch (error) {
        log?.("boot-sync-unavailable", { error: String(error) });
      }
      if (!session.send({ t: "game.start", startFrame, inputDelay: delay })) {
        return false;
      }
      startSent = true;
      emitLobby();
      return true;
    },
    setReady: (ready) => {
      if (closed || disconnected || self === null) return false;
      return session.send({ t: "player.ready", ready });
    },
    setPaused: (nextPaused) => {
      if (closed || disconnected) return false;
      // Record the intent even before the match starts; `startLockstep` honours
      // it so a tab hidden in the lobby pauses the room once it begins (T29).
      localPaused = nextPaused;
      applyPause();
      if (!lockstep) return false;
      return session.send({ t: "player.pause", paused: nextPaused });
    },
    setVideo: (enabled) => {
      if (closed || disconnected || self === null || !isHost()) return false;
      videoError = undefined;
      return session.send({ t: "video.set", enabled });
    },
    lobby,
    metrics: () => (metrics ? metrics.snapshot(lockstep ? lockstep.frame() : 0) : null),
    perfSnapshot: () => (perf ? perf.snapshot() : null),
    scores: () => scoreboard.rows(),
    session: () => session,
    close: () => {
      // The last player closes the relay input log on teardown; the last stepped
      // frame is one before the next to step (T30). While others still play, the
      // match goes on without us, whoever was the host (T57).
      const alone = roster.every((p) => p.slot === self);
      if (lockstep && logged() && isHost() && alone) {
        const lastFrame = lockstep.frame() - 1;
        if (lastFrame >= 0) session.send({ t: "game.end", frame: lastFrame });
      }
      closed = true;
      earlyInputs.clear();
      lockstep = null;
      metrics = null;
      bootState = null;
      bootSnapshotPublished = false;
      awaitingBoot = null;
      pendingBoot = null;
      pendingStart = null;
      videoEnabled = false;
      paused = false;
      localPaused = false;
      relayPaused = false;
      scoreboard.clear();
      deps.video?.stop();
      session.close();
    },
  };
}
