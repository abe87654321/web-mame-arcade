import { decodeInputLog, type InputLog } from "@wma/protocol";
import { loadCatalogue, findGame, type GameEntry } from "../catalogue";
import { gunzip } from "../core";
import { buildMameArgs } from "../core/options";
import { loadBrowserCore } from "../core/browser";
import { CoreCapabilityError } from "../core/errors";
import type { Core, FrameInputs } from "../core/types";
import { createAutofireState } from "../input/autofire";
import { BUTTON_BITS } from "../input/buttons";
import type { GamepadEventTarget, GamepadsProvider } from "../input/gamepad";
import { createInputSetup, type InputSetup } from "../input/setup";
import type { KeyboardTarget } from "../input/keyboard";
import type { StorageLike } from "../input/remap";
import {
  browserRtcFactory,
  browserWebSocketFactory,
  createMatch,
  createPerfMeter,
  createReplay,
  createPicture,
  createStream,
  createViewer,
  createVideoPublisher,
  createVideoSubscriber,
  defaultIceServers,
  GAME_FRAME_MS,
  liveKitFactoryFromEnv,
  relayConfigFromEnv,
  type IceServer,
  type LiveKitFactory,
  type LobbyState,
  type MatchStatus,
  type MetricsSnapshot,
  type NetplayMatch,
  type PerfSnapshot,
  type Replay,
  type RtcFactory,
  type Stream,
  type StreamPeerConnection,
  type StreamPicture,
  type StreamRole,
  type Viewer,
  type WebSocketFactory,
} from "../netplay";
import { installAudioCapture, type AudioCaptureEnv } from "../audio/capture";
import {
  browserUiDocument,
  renderTree,
  wrapElement,
  type UiDocument,
  type UiElement,
} from "../ui/view";
import {
  createArcadeClient,
  newPlayId,
  newRoomId,
  type PlayMode,
} from "./arcade-client";
import { createArcadePage, type ArcadeEnv, type ArcadePage } from "./arcade-page";
import { createAutofireGate } from "./autofire-gate";
import { buildLobby } from "./lobby-view";
import { httpBase } from "../netplay/snapshot-url";
import { createFullscreen, withoutOwnFullscreen } from "./fullscreen";
import { buildNetplayOverlay } from "./netplay-overlay";
import { buildReplay, type ReplayViewState } from "./replay-view";
import { buildScoreboard } from "./scoreboard-view";
import {
  browserScheduler,
  createPlayController,
  type FrameScheduler,
  type PlayController,
} from "./play-controller";
import {
  lobbyHref,
  startRouter,
  watchHref,
  type Route,
  type RouterTarget,
} from "./router";
import { createPacer } from "../netplay/pacer";
import { createSoloGame } from "./solo-game";
import {
  createGameControls,
  createTouchGame,
  createTouchMatchPlayer,
  type TouchGame,
  type TouchMenu,
} from "./touch-game";
import { createStreamTouch, readTouchReport, type TouchMessage } from "./stream-touch";
import { TOUCH_GAMES, type TouchGameMap } from "./touch-maps";
import {
  createTouchScreen,
  type TouchScreen,
  type TouchView,
  type TouchViewOptions,
} from "./touch-view";
import { createScoreRecorder, type ScoreRecorder } from "./score-recorder";
import { createSessionStore, type SessionStorageLike } from "./session";
import { buildStream } from "./stream-view";
import { buildViewer, type ViewerViewState } from "./viewer-view";
import { readInputScript } from "./test-input";
import { applyLocaleToDoc, gameName, translate, type Translate } from "../i18n";
import { createLocaleManager, type LocaleManager } from "../i18n/store";

/**
 * Resolve the netplay loop a catalogue entry asks for (T40). The catalogue flag
 * wins in production; the dev/e2e hook can force rollback for testing a driver
 * that has not passed the per-driver budget gate yet.
 */
export function rollbackConfig(
  entry: GameEntry,
  env: { forceRollback?: boolean },
): { rollback: boolean; rollbackWindow?: number } {
  return {
    rollback: entry.netplayMode === "rollback" || env.forceRollback === true,
    ...(entry.rollbackWindow !== undefined
      ? { rollbackWindow: entry.rollbackWindow }
      : {}),
  };
}

/**
 * Composition root (T13): route between the catalogue and a play page, booting
 * the core on demand. All browser globals are injected via `AppEnv`, so the
 * wiring is exercised in tests with fakes; `startApp` builds the real env.
 */

/** Relay wiring for netplay routes; injected so tests need no network. */
export interface NetplayEnv {
  relayUrl: string;
  token: string;
  iceServers: IceServer[];
  socketFactory: WebSocketFactory;
  factory: RtcFactory;
  /** Milliseconds clock for the lockstep wait timer; defaults to Date.now. */
  now?: () => number;
}

export interface AppEnv {
  doc: UiDocument;
  /** Container the current view is rendered into (cleared per route). */
  root: UiElement;
  /** Status line element, kept outside `root` so it survives view changes. */
  status: UiElement;
  /** The page's locale; the views read their strings from it. */
  locale: LocaleManager;
  target: RouterTarget;
  getHash: () => string;
  navigate: (href: string) => void;
  /**
   * Reload the page at the current route (T57). A page can boot only one MAME
   * core: the generated script declares global classes, so running it a second
   * time fails and the game never starts. Absent in tests.
   */
  reload?: () => void;
  scheduler: FrameScheduler;
  keyboard: KeyboardTarget;
  gamepads: GamepadsProvider;
  /**
   * Per-session input wiring (device assignment + hot-plug + Controls panel);
   * set by `startApp`. Absent in solo-only tests, which use the default config.
   */
  inputSetup?: InputSetup;
  /**
   * Set by `startApp`; absent in solo-only tests. A function because it needs
   * the signed-in player's token (T59): undefined means nobody is signed in.
   */
  netplay?: NetplayEnv | (() => NetplayEnv | undefined);
  /** Accounts, open rooms and scores for the lobby page (T59). */
  arcade: ArcadeEnv;
  /** Runs `listener` when the page is being closed or reloaded. */
  onPageHide?: (listener: () => void) => () => void;
  /** Render the dev netplay metrics overlay (T28); set by `startApp` in Dev. */
  devOverlay?: boolean;
  /** Generates a fresh room id for the lobby; it starts with the driver. */
  newRoomId?: (driver: string) => string;
  /**
   * Deterministic per-slot input for the netplay e2e harness (T26); set from
   * `window.__WMA_TEST_INPUT__` by `startApp`. Absent in normal play.
   */
  inputScript?: (slot: number, frame: number) => number;
  /**
   * Dev/e2e only: force rollback even when the catalogue says lockstep (T40).
   * Set from `window.__WMA_TEST_ROLLBACK__` by `startApp`.
   */
  forceRollback?: boolean;
  /**
   * Page-visibility source for the collaborative pause (T29). `startApp`
   * wires it to `document`; tests omit it, so no listener is attached.
   */
  visibility?: {
    /** Whether the page is currently hidden/occluded. */
    hidden(): boolean;
    /** Subscribe to visibility changes; returns an unsubscribe. */
    onChange(listener: () => void): () => void;
  };
  /** The shared canvas MAME renders into; set by `startApp`, absent in tests. */
  screen?: HTMLCanvasElement;
  /** Shows the touch controls over the game (T76); set by `startApp`. */
  touchScreen?: TouchScreen;
  /** The device is worked with fingers: a phone or tablet (T76). */
  touchDevice?: () => boolean;
  /** LiveKit room factory for the A/V fallback (T41); set by `startApp`. */
  liveKit?: LiveKitFactory;
  /** Tapped MAME audio for the host publisher (T41); set by `startApp`. */
  getAudioStream?: () => MediaStream | null;
  /**
   * Attach/detach the viewer's remote A/V stream (T41); set by `startApp` with
   * a real `<video>` element, absent in tests.
   */
  attachVideo?: (stream: MediaStream | null) => void;
  /**
   * Show a stream-play guest the host's video and audio, one track at a time;
   * null removes it (T56). Set by `startApp`, absent in tests.
   */
  playStream?: (track: MediaStreamTrack | null) => void;
  /** Stream play's PyroWave picture (T56); absent where workers are missing. */
  createStreamPicture?: () => StreamPicture;
}

export interface LoadCoreOptions {
  /** Arm netplay so the machine freezes at boot and the lockstep drives it. */
  netplay: boolean;
  /** The canvas MAME renders into; must be in the DOM before boot. */
  canvas?: unknown;
}

export interface AppDeps {
  env: AppEnv;
  games: readonly GameEntry[];
  loadCore: (entry: GameEntry, options: LoadCoreOptions) => Promise<Core>;
  /**
   * Fetch a closed match's gzip input-log artifact for the replay route (T35).
   * Wired to `GET /api/replays/<key>` by `startApp`; absent when the API is not
   * configured, in which case the replay route shows an error.
   */
  loadReplay?: (key: string) => Promise<Uint8Array>;
}

export interface AppController {
  destroy(): void;
}

function notFound(message: string): { tag: string; className: string; text: string } {
  return { tag: "p", className: "not-found", text: message };
}

export function matchStatusText(status: MatchStatus, t: Translate): string {
  switch (status) {
    case "connecting":
      return t("match.connecting");
    case "waiting-for-peers":
      return t("match.waitingForPeers");
    // A lockstep stall mid-match: the next frame's input is late. This is not
    // the lobby wait and must read differently, or a brief network hiccup looks
    // like a broken game (T31 field note).
    case "waiting":
      return t("match.waiting");
    case "running":
      return t("match.running");
    // A collaborative pause (T29): any player's tab is hidden/away.
    case "paused":
      return t("match.paused");
    // The room's match is running and nobody can be seated in it any more (T57).
    case "match-started":
      return t("match.started");
  }
}

/**
 * A replay may only run on the exact core the match used (docs/contracts/
 * core-version.md): a different core_hash/rom_hash/mame_commit is a guaranteed
 * false replay, so refuse it instead of stepping.
 */
export function assertReplayIdentity(entry: GameEntry, log: InputLog): void {
  if (log.meta.driver !== entry.driver) {
    throw new Error(`replay is for ${log.meta.driver}, not ${entry.driver}`);
  }
  if (log.meta.core_hash !== entry.coreVersion) {
    throw new Error("replay core hash does not match the catalogue");
  }
  if (log.meta.rom_hash !== entry.romHash) {
    throw new Error("replay ROM hash does not match the catalogue");
  }
  if (log.meta.mame_commit !== entry.mameCommit) {
    throw new Error("replay MAME commit does not match the catalogue");
  }
}

/** Classes of a panel host that must stay off the game picture (T58). */
function besidePicture(name: string, entry: GameEntry): string {
  return [name, "beside-picture", ...(entry.screen ? [entry.screen] : [])].join(" ");
}

export function createApp(deps: AppDeps): AppController {
  let play: PlayController | null = null;
  let page: ArcadePage | null = null;
  let recorder: ScoreRecorder | null = null;
  let stopRecorder: (() => void) | null = null;
  let match: NetplayMatch | null = null;
  let stream: Stream | null = null;
  let streamVideo: MediaStreamTrack | null = null;
  let viewer: Viewer | null = null;
  let viewerHandle: number | null = null;
  let replay: Replay | null = null;
  let replayHandle: number | null = null;
  let detachVisibility: (() => void) | null = null;
  let stopTouch: (() => void) | null = null;
  let inputHudTimer: ReturnType<typeof setInterval> | null = null;
  let token = 0;
  /** This page has already started a core (see `AppEnv.reload`). */
  let coreUsed = false;

  const loadCore: AppDeps["loadCore"] = (entry, options) => {
    coreUsed = true;
    return deps.loadCore(entry, options);
  };

  /** The page's current translator; missing keys fall back to English. */
  const t = (): Translate => translate(deps.env.locale.get());

  /** The game's name in the page's language (the catalogue itself stays English). */
  const gameTitle = (entry: GameEntry): string =>
    gameName(entry.driver, deps.env.locale.get(), entry.title);

  const setStatus = (text: string): void => {
    deps.env.status.textContent = text;
  };

  /**
   * Render the live scoreboard overlay (T32) into `host`, joining each score to
   * the roster name for its slot. Display only; the app re-renders it on every
   * score change for players and viewers.
   */
  const renderScores = (
    host: UiElement,
    rows: readonly { slot: number; score: number }[],
    names: ReadonlyMap<number, string>,
    translator: Translate,
  ): void => {
    host.textContent = "";
    host.append(
      renderTree(
        deps.env.doc,
        buildScoreboard(rows.map((row) => ({ ...row, name: names.get(row.slot) })), translator),
      ),
    );
  };

  const netplayEnv = (): NetplayEnv | undefined =>
    typeof deps.env.netplay === "function" ? deps.env.netplay() : deps.env.netplay;

  /**
   * Keep this session's best score for the lobby (T59). Without an account
   * there is nobody to keep it for.
   */
  const startRecorder = (
    entry: GameEntry,
    mode: PlayMode,
    source: { core: Core | null; slot: () => number; active: () => boolean },
  ): void => {
    const { session, client } = deps.env.arcade;
    const user = session.get();
    if (!user) return;
    const id = newPlayId();
    const { core, slot } = source;
    const active = createScoreRecorder({
      active: source.active,
      readScore: () => {
        if (!core) throw new Error("no core");
        return core.readScore(slot());
      },
      // The finger controls know when a game is on (T76), so a demo does not count.
      playing: () => {
        try {
          return core ? TOUCH_GAMES[entry.driver]?.read(core, slot()).playing : undefined;
        } catch {
          return undefined;
        }
      },
      save: (score) => {
        client
          .savePlay(user.token, { id, driver: entry.driver, mode, score })
          .catch((error: unknown) => console.warn("[scores]", String(error)));
      },
    });
    recorder = active;
    const timer = setInterval(() => active.sample(), 1000);
    const offHide = deps.env.onPageHide?.(() => active.finish());
    stopRecorder = () => {
      clearInterval(timer);
      offHide?.();
      active.finish();
    };
  };

  /** Show the lobby: the home page, or one game's page. */
  const showLobby = (game: GameEntry | null, notice?: string, onSession?: () => void): void => {
    page = createArcadePage({
      ...deps.env.arcade,
      doc: deps.env.doc,
      root: deps.env.root,
      games: deps.games,
      game,
      navigate: deps.env.navigate,
      ...(notice ? { notice } : {}),
      ...(onSession ? { onSession } : {}),
      ...(deps.env.newRoomId ? { newRoomId: deps.env.newRoomId } : {}),
      locale: deps.env.locale,
    });
  };

  /**
   * Stopping a core must never keep the player on the page (T60). MAME's own
   * exit hook throws: `emscripten_post.js` binds it before the core has loaded.
   */
  const stopCore = (owner: { destroy(): void } | { close(): void } | null): void => {
    try {
      if (!owner) return;
      if ("destroy" in owner) owner.destroy();
      else owner.close();
    } catch (error) {
      console.warn("[core] did not stop cleanly:", String(error));
    }
  };

  const teardown = (): void => {
    page?.destroy();
    page = null;
    // First, while the core can still be read.
    stopRecorder?.();
    stopRecorder = null;
    recorder = null;
    if (inputHudTimer !== null) {
      clearInterval(inputHudTimer);
      inputHudTimer = null;
    }
    detachVisibility?.();
    detachVisibility = null;
    stopTouch?.();
    stopTouch = null;
    match?.close();
    match = null;
    if (stream) {
      stream.close();
      stream = null;
      streamVideo?.stop();
      streamVideo = null;
      deps.env.playStream?.(null);
    }
    if (viewerHandle !== null) {
      deps.env.scheduler.cancel(viewerHandle);
      viewerHandle = null;
    }
    stopCore(viewer);
    viewer = null;
    if (replayHandle !== null) {
      deps.env.scheduler.cancel(replayHandle);
      replayHandle = null;
    }
    stopCore(replay);
    replay = null;
    stopCore(play);
    play = null;
  };

  const now = (): number => (netplayEnv()?.now ?? (() => Date.now()))();

  /**
   * Mount the live viewer (T31): join the room as a viewer, boot the frozen core
   * (already loaded), render the viewer overlay and drive `viewer.tick` from the
   * frame scheduler. `core` is owned by the viewer controller from here.
   */
  const startViewer = (
    core: Core,
    entry: GameEntry,
    room: string,
    netplay: NetplayEnv,
  ): void => {
    const host = deps.env.doc.createElement("div");
    host.className = besidePicture("viewer-host", entry);
    // Live scoreboard overlay for the viewer (T32); names come from the roster.
    const scoreboardHost = deps.env.doc.createElement("div");
    scoreboardHost.className = besidePicture("scoreboard-host", entry);
    let state: ViewerViewState = { status: "connecting", players: [], video: false };
    const renderViewer = (): void => {
      host.textContent = "";
      host.append(
        renderTree(
          deps.env.doc,
          buildViewer(state, {
            onLeave: () => deps.env.navigate(lobbyHref(entry.driver)),
            t: t(),
          }),
        ),
      );
    };
    // The A/V subscriber (T41) is created only when a LiveKit factory is wired;
    // the viewer controller drives it from the relay's `livekit.access`.
    const video = deps.env.liveKit
      ? createVideoSubscriber({
          factory: deps.env.liveKit,
          log: (event, fields) => console.warn("[viewer]", event, fields),
        })
      : undefined;
    viewer = createViewer({
      core,
      config: { relayUrl: netplay.relayUrl, token: netplay.token, room },
      socketFactory: netplay.socketFactory,
      now: netplay.now ?? (() => Date.now()),
      onStatus: (status) => {
        state = { ...state, status };
        renderViewer();
      },
      onPlayers: (players) => {
        state = { ...state, players };
        renderViewer();
      },
      onScores: (rows) =>
        renderScores(
          scoreboardHost,
          rows,
          new Map(state.players.map((player) => [player.slot, player.name])),
          t(),
        ),
      ...(video ? { video } : {}),
      onVideo: (stream) => {
        deps.env.attachVideo?.(stream);
        state = { ...state, video: stream !== null };
        renderViewer();
      },
      onNewMatch: () => deps.env.reload?.(),
      version: pageVersion(),
      log: (event, fields) => console.warn("[viewer]", event, fields),
    });
    renderViewer();
    deps.env.root.append(host);
    deps.env.root.append(scoreboardHost);
    setStatus(t()("status.watching", { title: gameTitle(entry) }));
    const loop = (): void => {
      viewer?.tick(now());
      viewerHandle = deps.env.scheduler.request(loop);
    };
    viewerHandle = deps.env.scheduler.request(loop);
  };

  /**
   * Mount stream play (T56): join the stream room; the first player there boots
   * the core and hosts, everyone else gets its picture. Guests also send buttons;
   * watchers have no seat.
   */
  const startStream = (
    entry: GameEntry,
    room: string,
    watch: boolean,
    netplay: NetplayEnv,
  ): void => {
    const myToken = token;
    const host = deps.env.doc.createElement("div");
    host.className = besidePicture("viewer-host", entry);
    const inputSetup = deps.env.inputSetup;
    let booted = false;
    // Finger controls (T83). The host steers for every phone, its own included.
    const touchMap = entry.controls === "phone" ? TOUCH_GAMES[entry.driver] : undefined;
    const touchScreen =
      touchMap && deps.env.touchDevice?.() === true ? deps.env.touchScreen : undefined;
    const clock = netplay.now ?? (() => performance.now());
    let hosted: Core | null = null;
    let view: TouchView | null = null;
    /** Tell the host what this phone's menu says, when it changed. */
    let told = "";
    const tellSettings = (): void => {
      if (!view) return;
      const { sensitivity, speed, autoContinue } = view.settings;
      const message: TouchMessage = { t: "settings", sensitivity, speed, autoContinue };
      const text = JSON.stringify(message);
      if (text !== told) stream?.message(message);
      told = text;
    };
    const touch = touchMap
      ? createStreamTouch({
          core: {
            // Only asked while the game runs.
            readMemory: (cpu, space, addr, len) => {
              if (!hosted?.readMemory) throw new CoreCapabilityError("readMemory", "T32");
              return hosted.readMemory(cpu, space, addr, len);
            },
          },
          map: touchMap,
          now: clock,
          send: (slot, report) => stream?.message(report, slot),
        })
      : null;
    // With finger controls the stream's panel is part of the Config menu, but for
    // a guest without a picture, who has nothing to play yet.
    let configOpen = false;
    let shown = false;
    const placePanel = (): void => {
      if (!shown) return;
      const away = ["connecting", "waiting-for-host", "disconnected"].includes(
        stream?.state().status ?? "connecting",
      );
      host.className = `viewer-host with-touch${configOpen || away ? "" : " closed"}`;
    };
    /** Fingers and the Config menu on a phone that plays, as host or as guest. */
    const mountTouch = (
      screen: TouchScreen,
      map: TouchGameMap,
      to: Pick<TouchViewOptions, "onDown" | "onMove" | "onUp" | "onCoin" | "onStart"> & {
        guest?: boolean;
      },
    ): TouchView => {
      const mounted = screen.mount({
        ...to,
        picture: map.picture,
        ...(map.aspect ? { aspect: map.aspect } : {}),
        online: true,
        ...(map.second ? { second: map.second } : {}),
        ...(map.doubleTap ? { doubleTap: true } : {}),
        ...(map.stick ? { stick: map.stick } : {}),
        ...(map.tapAttack ? { tapAttack: true } : {}),
        ...(map.aims ? { aims: true } : {}),
        onPause: (on) => {
          configOpen = on;
          placePanel();
        },
        t: t(),
      });
      stopTouch = mounted.destroy;
      return mounted;
    };
    const showTouch: TouchView["show"] = (phase, credits, missing, firing) => {
      view?.show(phase, credits, missing, firing);
      // The touch view says what to do in its place.
      if (!shown) setStatus("");
      shown = true;
      placePanel();
    };
    const ownSlot = (): number | undefined =>
      stream?.state().players.find((player) => player.self)?.slot;
    const mountHostTouch = (): void => {
      const self = ownSlot();
      if (!touchScreen || !touchMap || !touch || self === undefined) return;
      const mounted = mountTouch(touchScreen, touchMap, {
        onDown: (id, at, time) => mine.controls.down(id, at, time),
        onMove: (id, at) => mine.controls.move(id, at),
        onUp: (id, time, cancelled) => mine.controls.up(id, time, cancelled),
        onCoin: () => mine.player.coin(),
        onStart: () => mine.player.start(),
      });
      const mine = touch.addSelf(self, () => mounted.settings, showTouch);
      view = mounted;
      showTouch("ready", 0, 1);
    };
    const mountGuestTouch = (): void => {
      if (!touchScreen || !touchMap) return;
      const tell = (message: TouchMessage): void => stream?.message(message);
      view = mountTouch(touchScreen, touchMap, {
        guest: true,
        onDown: (id, at, time) => tell({ t: "down", id, at, time }),
        onMove: (id, at) => tell({ t: "move", id, at }),
        onUp: (id, time, cancelled) => tell({ t: "up", id, time, cancelled }),
        onCoin: () => tell({ t: "coin" }),
        onStart: () => tell({ t: "start" }),
      });
    };
    /** The input loop; `core` is a no-op for a guest, which runs no game. */
    const startInput = (
      core: Pick<Core, "load" | "destroy">,
      role: StreamRole,
      hosted?: Core,
    ): void => {
      // Watching is not playing: it leaves no score behind.
      if (role !== "watcher") {
        startRecorder(entry, "stream", {
          // Only the host runs the game, so a guest's score is not known here.
          core: hosted ?? null,
          slot: () => 0,
          active: () => stream?.state().status === "playing",
        });
      }
      // A stream has no game to read here (a guest runs no core at all), so its
      // auto-fire is plain rhythm, ungated. As in the play route it is absent
      // only in finger mode (a touch device on a phone game), where the finger
      // controls own it; a computer player of a phone game keeps its left-Ctrl /
      // pad-X toggle. A watcher does not play, so none at all.
      const indicator =
        role !== "watcher" && !(touchScreen && touchMap)
          ? deps.env.doc.createElement("div")
          : null;
      if (indicator) {
        indicator.className = "autofire-indicator";
        deps.env.root.append(indicator);
      }
      const streamAutofire =
        indicator === null
          ? undefined
          : createAutofireState({
              managed: [],
              onChange: (slot, on) => {
                indicator.className =
                  slot === 0 && on ? "autofire-indicator on" : "autofire-indicator";
                indicator.textContent = slot === 0 && on ? t()("touch.autoFireOn") : "";
              },
            });
      play = createPlayController({
        core,
        entry,
        document: deps.env.doc,
        scheduler: deps.env.scheduler,
        keyboard: deps.env.keyboard,
        gamepads: deps.env.gamepads,
        onStatus: setStatus,
        onInputs: (inputs) => recorder?.buttons(inputs[0] ?? 0),
        ...(inputSetup ? { inputConfig: () => inputSetup.config() } : {}),
        ...(streamAutofire ? { autofire: streamAutofire } : {}),
        lockstep: {
          tick: (mask) => {
            if (role === "guest") tellSettings();
            stream?.tick(mask);
          },
        },
      });
    };
    const active = createStream({
      config: {
        relayUrl: netplay.relayUrl,
        token: netplay.token,
        room,
        iceServers: netplay.iceServers,
      },
      watch,
      seats: entry.maxPlayers,
      socketFactory: netplay.socketFactory,
      createPeerConnection: (config) =>
        netplay.factory.createPeerConnection(config) as StreamPeerConnection,
      now: netplay.now ?? (() => performance.now()),
      getVideoTrack: () => {
        // Before the core boots the canvas has no picture to capture. Without
        // a frame rate the browser sends each new frame as soon as it is drawn.
        if (!booted) return null;
        streamVideo ??= deps.env.screen?.captureStream().getVideoTracks()[0] ?? null;
        return streamVideo;
      },
      releaseVideoTrack: () => {
        streamVideo?.stop();
        streamVideo = null;
      },
      getAudioTrack: () => deps.env.getAudioStream?.()?.getAudioTracks()[0] ?? null,
      audioCodecs: () =>
        globalThis.RTCRtpSender?.getCapabilities?.("audio")?.codecs ?? [],
      onRole: (role) => {
        if (myToken !== token) return;
        if (role !== "host") {
          startInput(
            { load: () => Promise.resolve(), destroy: () => {} } as Pick<Core, "load" | "destroy">,
            role,
          );
          if (role === "guest") mountGuestTouch();
          return;
        }
        touchScreen?.prepareStream(entry.screen);
        if (deps.env.screen) {
          // The canvas is what guests see, so it takes the game's shape (T64).
          const screenUi = wrapElement(deps.env.screen);
          if (!touchScreen) {
            screenUi.className = ["stream-source", entry.screen ?? ""].join(" ").trim();
          }
          deps.env.root.append(screenUi);
        }
        setStatus(t()("status.loadingGame", { title: gameTitle(entry) }));
        void loadCore(entry, { netplay: true, canvas: deps.env.screen })
          .then((core) => {
            if (myToken !== token) {
              stopCore(core);
              return;
            }
            booted = true;
            hosted = core;
            startInput(core, role, core);
            active.setCore(core);
            mountHostTouch();
          })
          .catch((error: unknown) => {
            if (myToken !== token) return;
            setStatus(
              t()("status.failedLoad", { title: gameTitle(entry), error: String(error) }),
            );
          });
      },
      ...(deps.env.createStreamPicture
        ? { picture: deps.env.createStreamPicture() }
        : {}),
      onTrack: (track) => deps.env.playStream?.(track),
      onState: (state) => {
        placePanel();
        host.textContent = "";
        host.append(
          renderTree(
            deps.env.doc,
            buildStream(state, {
              onLeave: () => deps.env.navigate(lobbyHref(entry.driver)),
              onPicture: (mode) => active.setPicture(mode),
              t: t(),
            }),
          ),
        );
      },
      ...(touchMap && touch
        ? {
            messages: {
              ...(touchScreen
                ? {
                    onOpen: () => {
                      // The host, or a new one, does not know this phone yet.
                      told = "";
                      tellSettings();
                    },
                  }
                : {}),
              onMessage: (from, data) => {
                if (hosted || stream?.state().role === "host") {
                  touch.receive(from, data);
                  return;
                }
                const report = readTouchReport(data);
                if (!report) return;
                // The recorder waits for Start, which the host presses for a phone.
                if (report.phase === "playing") recorder?.buttons(BUTTON_BITS.start);
                showTouch(report.phase, report.credits, report.missing, report.firing);
              },
              onClose: (from) => touch.drop(from),
            },
            buttons: (slot, frame, held) => {
              const mask = touch.buttons(slot, frame, held);
              if (view && slot === ownSlot()) recorder?.buttons(mask);
              return mask;
            },
          }
        : {}),
      log: (event, fields) => console.warn("[stream]", event, fields),
    });
    stream = active;
    deps.env.root.append(host);
    setStatus(t()("status.connectingRoom"));
  };

  const render = (route: Route): void => {
    teardown();
    token += 1;
    const myToken = token;
    deps.env.root.textContent = "";
    setStatus("");

    // A page boots one core and cannot really stop it, so whatever comes after a
    // game, the lobby included, starts on a new page (T57, T60).
    if (coreUsed && deps.env.reload) {
      setStatus(t()("status.loading"));
      deps.env.reload();
      return;
    }

    if (route.kind === "list") {
      showLobby(null);
      return;
    }

    if (route.kind === "not-found") {
      deps.env.root.append(
        renderTree(deps.env.doc, notFound(t()("notFound.noSuchPage", { path: route.path }))),
      );
      return;
    }

    const entry = findGame(deps.games, route.driver);
    if (!entry) {
      deps.env.root.append(
        renderTree(deps.env.doc, notFound(t()("notFound.unknownGame", { driver: route.driver }))),
      );
      return;
    }

    if (route.kind === "lobby") {
      showLobby(entry);
      return;
    }

    // Replay route (T35): fetch the closed log, verify it against the catalogue
    // entry, then replay it on a frozen core. Needs no relay, so it is handled
    // before the room/netplay guard.
    if (route.kind === "replay") {
      const replayScreen = deps.env.screen ? wrapElement(deps.env.screen) : null;
      if (replayScreen) deps.env.root.append(replayScreen);
      const host = deps.env.doc.createElement("div");
      host.className = "replay-host";
      let state: ReplayViewState = {
        status: "loading",
        driver: entry.driver,
        frame: 0,
        endFrame: 0,
        players: [],
      };
      const renderReplay = (): void => {
        host.textContent = "";
        host.append(
          renderTree(
            deps.env.doc,
            buildReplay(state, {
              onPause: () => replay?.pause(),
              onResume: () => replay?.play(),
              onRestart: () => replay?.restart(),
              onLeave: () => deps.env.navigate(lobbyHref(entry.driver)),
              t: t(),
            }),
          ),
        );
      };
      renderReplay();
      deps.env.root.append(host);
      setStatus(t()("status.loadingReplay", { title: gameTitle(entry) }));
      const loadReplay = deps.loadReplay;
      if (!loadReplay) {
        state = { ...state, status: "error", error: "replay loading is not configured" };
        renderReplay();
        return;
      }
      void loadReplay(route.key)
        .then(async (bytes) => {
          const log = decodeInputLog(await gunzip(bytes));
          assertReplayIdentity(entry, log);
          const core = await loadCore(entry, {
            netplay: true,
            ...(deps.env.screen ? { canvas: deps.env.screen } : {}),
          });
          if (myToken !== token) {
            stopCore(core);
            return;
          }
          replay = createReplay({
            core,
            log,
            onStatus: (status) => {
              state = { ...state, status };
              renderReplay();
            },
            onProgress: ({ frame, endFrame }) => {
              state = { ...state, frame, endFrame };
              renderReplay();
            },
          });
          state = {
            ...state,
            status: replay.status(),
            frame: replay.frame(),
            endFrame: replay.endFrame(),
            players: log.start.players.map((player) => ({
              slot: player.slot,
              name: player.name,
            })),
          };
          renderReplay();
          setStatus(t()("status.replaying", { title: gameTitle(entry) }));
          const loop = (): void => {
            replay?.tick(now());
            replayHandle = deps.env.scheduler.request(loop);
          };
          replayHandle = deps.env.scheduler.request(loop);
        })
        .catch((error: unknown) => {
          if (myToken !== token) return;
          setStatus("");
          state = { ...state, status: "error", error: String(error) };
          renderReplay();
        });
      return;
    }

    const netplay = netplayEnv();
    if (route.room && !netplay) {
      // A room link, opened by somebody who is not signed in yet.
      showLobby(entry, t()("status.signInToEnter"), () => render(route));
      return;
    }

    if (route.kind === "stream") {
      if (netplay) startStream(entry, route.room, route.watch, netplay);
      return;
    }

    // The canvas must be in the DOM before the core boots (SDL creates the
    // WebGL context during runtime init), so mount it first, then load.
    const screenUi = deps.env.screen ? wrapElement(deps.env.screen) : null;
    if (screenUi) deps.env.root.append(screenUi);

    // Controls panel (T12): assign a keyboard/gamepad per player and rebind
    // keys. Present on every play route; re-rendered after any in-panel action.
    const inputSetup = deps.env.inputSetup;
    const byTouch = entry.controls === "phone" && deps.env.touchDevice?.() === true;
    const touchMap =
      byTouch && route.kind === "play"
        ? TOUCH_GAMES[entry.driver]
        : undefined;
    const touchScreen = touchMap ? deps.env.touchScreen : undefined;
    // The picture leaves room for the thumb, so it must have its size before boot.
    touchScreen?.prepare();
    if (inputSetup && route.kind === "play" && !touchScreen) {
      const panel = deps.env.doc.createElement("div");
      panel.className = "controls-host";
      const toggle = deps.env.doc.createElement("button");
      toggle.className = "controls-toggle";
      toggle.textContent = t()("controls.panel");
      const body = deps.env.doc.createElement("div");
      body.className = "controls-body";
      const rerender = (): void => {
        body.textContent = "";
        body.append(renderTree(deps.env.doc, inputSetup.ui.view()));
      };
      rerender();
      toggle.addEventListener("click", () => {
        body.className =
          body.className.indexOf("open") === -1
            ? "controls-body open"
            : "controls-body";
      });
      body.addEventListener("click", () => {
        setTimeout(rerender, 0);
      });
      panel.append(toggle);
      panel.append(body);
      deps.env.root.append(panel);
    }

    // Playing alone has no room panel, so it gets its own way back (T59).
    if (route.kind === "play" && !route.room) {
      deps.env.root.append(
        renderTree(deps.env.doc, {
          tag: "div",
          className: "lobby-room docked",
          children: [
            {
              tag: "button",
              className: "lobby-menu playing",
              text: t()("controls.leave"),
              onClick: () => deps.env.navigate(lobbyHref(entry.driver)),
            },
          ],
        }),
      );
    }

    // The lobby overlay is a fixed-position element the match re-renders from
    // its `onLobby` snapshots (T27); created before the core loads so it can be
    // appended on top of the canvas.
    const lobbyHost: UiElement | null =
      route.kind === "play" && route.room && netplay
        ? deps.env.doc.createElement("div")
        : null;
    if (lobbyHost) lobbyHost.className = "lobby-host";
    // Live scoreboard overlay for the player (T32), next to the lobby.
    const scoreboardHost: UiElement | null = lobbyHost
      ? deps.env.doc.createElement("div")
      : null;
    if (scoreboardHost) scoreboardHost.className = besidePicture("scoreboard-host", entry);

    setStatus(t()("status.loadingGame", { title: gameTitle(entry) }));
    // The page always runs the core, alone too (T78). A core that runs itself
    // reads MAME's own keys (Ctrl and Alt fire) and no gamepad, not our controls.
    void loadCore(entry, { netplay: true, canvas: deps.env.screen })
      .then((core) => {
        if (myToken !== token) {
          stopCore(core);
          return;
        }
        if (route.kind === "watch" && netplay) {
          startViewer(core, entry, route.room, netplay);
          return;
        }
        if (route.room && netplay && lobbyHost) {
          const host = lobbyHost;
          const room = route.room;
          // Dev-only metrics overlay (T28), over the canvas next to the lobby.
          const overlayHost =
            deps.env.devOverlay === true ? deps.env.doc.createElement("div") : null;
          if (overlayHost) {
            overlayHost.className = besidePicture("netplay-overlay-host", entry);
          }
          // DEV-only tick/rAF meter (T54); never created in a production build.
          const perfMeter = overlayHost
            ? createPerfMeter({ now: () => performance.now() })
            : undefined;
          if (perfMeter) {
            // The perf e2e resets after the WASM/JIT warm-up so the report is
            // steady-state, not first-step compilation.
            (
              globalThis as unknown as { __WMA_PERF_RESET__?: () => void }
            ).__WMA_PERF_RESET__ = () => perfMeter.reset();
          }
          // Centred until a match starts, then docked in the corner. A lost
          // connection keeps the current place: the match may still be running.
          let docked = false;
          let menuOpen = false;
          const renderLobby = (state: LobbyState): void => {
            if (state.roomStatus !== "disconnected" && state.roomStatus !== "started") {
              docked = state.roomStatus !== "waiting";
            }
            if (!docked) menuOpen = false;
            host.textContent = "";
            host.append(
              renderTree(
                deps.env.doc,
                buildLobby(state, {
                  title: gameTitle(entry),
                  seats: entry.maxPlayers,
                  docked,
                  menuOpen,
                  onToggleMenu: () => {
                    menuOpen = !menuOpen;
                    renderLobby(match?.lobby() ?? state);
                  },
                  onWatch: () =>
                    deps.env.navigate(watchHref(entry.driver, room)),
                  onStart: () => {
                    if (match?.start()) return;
                    setStatus(
                      match?.isHost()
                        ? t()("status.waitingPlayers")
                        : t()("status.onlyHostCanStart"),
                    );
                  },
                  onSetReady: (ready) => {
                    match?.setReady(ready);
                  },
                  onToggleVideo: (enabled) => {
                    match?.setVideo(enabled);
                  },
                  onLeave: () => deps.env.navigate(lobbyHref(entry.driver)),
                  t: t(),
                }),
              ),
            );
          };
          // Host-side A/V publisher (T41): publishes the shared canvas + tapped
          // MAME audio when the relay hands this host LiveKit credentials.
          const publisher =
            deps.env.screen && deps.env.liveKit
              ? createVideoPublisher({
                  factory: deps.env.liveKit,
                  canvas: deps.env.screen,
                  getAudioStream: deps.env.getAudioStream ?? (() => null),
                  log: (event, fields) => console.warn("[netplay]", event, fields),
                })
              : undefined;
          match = createMatch({
            core,
            ...rollbackConfig(entry, deps.env),
            config: {
              relayUrl: netplay.relayUrl,
              token: netplay.token,
              room,
              role: "player",
              iceServers: netplay.iceServers,
            },
            // The host announces this so the relay can fill room.state and open
            // an input log (T30); DIPs default until a DIP UI exists.
            game: {
              driver: entry.driver,
              coreHash: entry.coreVersion,
              mameCommit: entry.mameCommit,
              romHash: entry.romHash,
              dips: {},
            },
            socketFactory: netplay.socketFactory,
            factory: netplay.factory,
            // Monotonic and sub-millisecond: the match paces game frames on it,
            // independent of the display's refresh rate (T55).
            now: netplay.now ?? (() => performance.now()),
            frameMs: GAME_FRAME_MS,
            onStatus: (status) => setStatus(matchStatusText(status, t())),
            onLobby: renderLobby,
            // Live per-slot scores (T32); names come from the lobby roster.
            ...(scoreboardHost
              ? {
                  onScores: (rows: readonly { slot: number; score: number }[]) =>
                    renderScores(
                      scoreboardHost,
                      rows,
                      new Map(
                        (match?.lobby().players ?? []).map((player) => [
                          player.slot,
                          player.name,
                        ]),
                      ),
                      t(),
                    ),
                }
              : {}),
            log: (event, fields) => console.warn("[netplay]", event, fields),
            ...(publisher ? { video: publisher } : {}),
            ...(deps.env.inputScript ? { inputScript: deps.env.inputScript } : {}),
            ...(overlayHost
              ? {
                  onMetrics: (snapshot: MetricsSnapshot) => {
                    (
                      globalThis as unknown as {
                        __WMA_METRICS__?: MetricsSnapshot;
                      }
                    ).__WMA_METRICS__ = snapshot;
                    // Keep the perf probe's two snapshots in step: a stale
                    // pre-step perf sample must not be paired with live metrics.
                    if (perfMeter) {
                      (
                        globalThis as unknown as {
                          __WMA_PERF__?: PerfSnapshot;
                        }
                      ).__WMA_PERF__ = perfMeter.snapshot();
                    }
                    overlayHost.textContent = "";
                    overlayHost.append(
                      renderTree(
                        deps.env.doc,
                        buildNetplayOverlay({
                          frame: snapshot.frame,
                          framesSent: snapshot.framesSent,
                          ...(snapshot.inputLeadFrames === undefined
                            ? {}
                            : { inputLeadFrames: snapshot.inputLeadFrames }),
                          status: matchStatusText(match?.status() ?? "running", t()),
                          ...(perfMeter ? { perf: perfMeter.snapshot() } : {}),
                          peers: snapshot.peers,
                        }, t()),
                      ),
                    );
                  },
                }
              : {}),
            ...(perfMeter
              ? {
                  perf: perfMeter,
                  onPerf: (snapshot: PerfSnapshot) => {
                    (
                      globalThis as unknown as {
                        __WMA_PERF__?: PerfSnapshot;
                      }
                    ).__WMA_PERF__ = snapshot;
                  },
                }
              : {}),
          });
          renderLobby(match.lobby());
          // Collaborative pause on tab visibility (T29): hiding/occluding the
          // tab tells the relay to pause the room, so peers are not left
          // waiting on a throttled requestAnimationFrame.
          if (deps.env.visibility) {
            const visibility = deps.env.visibility;
            detachVisibility = visibility.onChange(() => {
              match?.setPaused(visibility.hidden());
            });
          }
          deps.env.root.append(host);
          if (overlayHost) deps.env.root.append(overlayHost);
          if (scoreboardHost) deps.env.root.append(scoreboardHost);
        }
        const running = match;
        startRecorder(entry, running ? "online" : "solo", {
          core,
          slot: () => running?.lobby().players.find((player) => player.self)?.slot ?? 0,
          active: () => !running || running.status() === "running",
        });
        let touch: TouchGame | null = null;
        const soloPacer = () =>
          createPacer({ frameMs: GAME_FRAME_MS, now: () => performance.now(), maxDebt: 2 });
        // The page's auto-fire toggle (left Ctrl / the pad's X) and its
        // indicator, shown only while on. Finger mode's touch view owns
        // auto-fire, so neither exists there.
        const indicator =
          touchScreen && touchMap ? null : deps.env.doc.createElement("div");
        if (indicator) indicator.className = "autofire-indicator";
        const autofire =
          touchScreen && touchMap
            ? null
            : createAutofireState({
                managed: running ? [0] : [0, 1], // netplay sends only local slot 0
                onChange: (slot, on) => {
                  if (!indicator) return;
                  indicator.className =
                    slot === 0 && on ? "autofire-indicator on" : "autofire-indicator";
                  indicator.textContent = slot === 0 && on ? t()("touch.autoFireOn") : "";
                },
              });
        const gateMap = autofire ? TOUCH_GAMES[entry.driver] : undefined;
        const gate =
          autofire && gateMap
            ? createAutofireGate({ core, map: gateMap, state: autofire })
            : null;
        if (autofire && !gate) {
          // No touch map for this driver: plain rhythm for every slot.
          autofire.setGate(0, null);
          autofire.setGate(1, null);
        }
        if (indicator) deps.env.root.append(indicator);
        let frameLoop: { tick(localMask: number, inputs: FrameInputs): void } =
          running ??
          createSoloGame({
            core,
            pacer: soloPacer(),
            ...(autofire && gate
              ? {
                  // A local slot plays its own game seat when alone.
                  onFrame: () => {
                    for (const s of [0, 1]) {
                      if (autofire.isOn(s)) gate.update(s, s);
                    }
                  },
                }
              : {}),
          });
        if (touchScreen && touchMap) {
          let menu: TouchMenu | null = null;
          const view = touchScreen.mount({
            picture: touchMap.picture,
            ...(touchMap.aspect ? { aspect: touchMap.aspect } : {}),
            online: running !== null,
            slowEnemies: touchMap.player !== undefined,
            ...(touchMap.second ? { second: touchMap.second } : {}),
            ...(touchMap.doubleTap ? { doubleTap: true } : {}),
            ...(touchMap.stick ? { stick: touchMap.stick } : {}),
            ...(touchMap.tapAttack ? { tapAttack: true } : {}),
            ...(touchMap.aims ? { aims: true } : {}),
            onDown: (id, at, time) => controls.down(id, at, time),
            onMove: (id, at) => controls.move(id, at),
            onUp: (id, time, cancelled) => controls.up(id, time, cancelled),
            onCoin: () => menu?.coin(),
            onStart: () => menu?.start(),
            onPause: (on) => touch?.pause(on),
            t: t(),
          });
          const controls = createGameControls(touchMap, () => view.settings);
          stopTouch = view.destroy;
          const player = {
            core,
            map: touchMap,
            controls,
            now: () => performance.now(),
            autoContinue: () => view.settings.autoContinue,
            onChange: view.show,
          };
          if (running) {
            const online = createTouchMatchPlayer({
              ...player,
              slot: () => running.lobby().players.find((seat) => seat.self)?.slot ?? 0,
              nextFrame: () => running.frame(),
            });
            let shown = false;
            frameLoop = {
              tick: (held) =>
                running.tick((frame) => {
                  // The first frame: the match has begun.
                  if (!shown) view.show("ready", 0, 1);
                  shown = true;
                  const mask = online.buttons(frame, held);
                  recorder?.buttons(mask);
                  return mask;
                }),
            };
            menu = online;
          } else {
            touch = createTouchGame({
              ...player,
              pacer: soloPacer(),
              enemySpeed: () => view.settings.enemySpeed,
              onButtons: (mask) => recorder?.buttons(mask),
            });
            menu = touch;
            frameLoop = touch;
          }
        }
        // Online: the gate follows the match's frame clock. The read is keyed
        // by frame, so a re-evaluation of our input for the same frame
        // (resync, rollback) is a no-op; the mask is whatever was sampled.
        if (running && autofire && gate) {
          const match = running;
          let lastGate = -1;
          frameLoop = {
            tick: (held) =>
              match.tick((frame) => {
                if (frame !== lastGate && autofire.isOn(0)) {
                  lastGate = frame;
                  gate.update(0, match.lobby().players.find((p) => p.self)?.slot ?? 0);
                }
                return held;
              }),
          };
        }
        play = createPlayController({
          core,
          entry,
          document: deps.env.doc,
          scheduler: deps.env.scheduler,
          keyboard: deps.env.keyboard,
          gamepads: deps.env.gamepads,
          // The touch view says what to do in its place.
          ...(touch ? {} : { onStatus: setStatus }),
          onInputs: (inputs) => recorder?.buttons(inputs[0] ?? 0),
          ...(inputSetup ? { inputConfig: () => inputSetup.config() } : {}),
          lockstep: frameLoop,
          ...(screenUi && !touchScreen ? { screen: screenUi } : {}),
          ...(autofire ? { autofire } : {}),
        });
        if (touch) setStatus("");
        if (!screenUi) deps.env.root.append(play.screen);
        // DEV-only: expose the sampled per-slot mask so a stuck control (e.g. a
        // gamepad the browser is not delivering) can be diagnosed from the
        // console: `__WMA_INPUTS__()` while pressing a button.
        if (deps.env.devOverlay === true && !touchScreen) {
          const controller = play;
          (
            globalThis as unknown as { __WMA_INPUTS__?: () => readonly number[] }
          ).__WMA_INPUTS__ = () => controller.inputs();
          // DEV HUD: live per-slot mask + raw gamepad state, so a control that
          // is not reaching the app can be seen in-game without DevTools.
          const hud = deps.env.doc.createElement("div");
          hud.className = "input-hud";
          deps.env.root.append(hud);
          inputHudTimer = setInterval(() => {
            const pads =
              (
                globalThis as unknown as {
                  navigator?: { getGamepads?: () => (Gamepad | null)[] };
                }
              ).navigator?.getGamepads?.() ?? [];
            const padText = Array.from(pads)
              .filter((p): p is Gamepad => p !== null)
              .map((p) => {
                const buttons = Array.from(p.buttons)
                  .map((b, i) => (b.pressed ? i : -1))
                  .filter((i) => i >= 0);
                const axes = Array.from(p.axes).map((v) => Number(v).toFixed(2));
                return `#${p.index} map=${p.mapping || "-"} btn=[${buttons.join(",")}] ax=[${axes.join(",")}]`;
              })
              .join(" ");
            hud.textContent = `P1..4=${controller.inputs().join(",")} ${padText}`;
          }, 100);
        }
      })
      .catch((error: unknown) => {
        if (myToken !== token) return;
        setStatus("");
        deps.env.root.append(
          renderTree(
            deps.env.doc,
            notFound(
              t()("status.failedLoad", { title: gameTitle(entry), error: String(error) }),
            ),
          ),
        );
      });
  };

  const stop = startRouter(deps.env.target, deps.env.getHash, render);
  return {
    destroy: () => {
      token += 1;
      stop();
      teardown();
    },
  };
}

export interface StartOptions {
  catalogueUrl?: string;
  loadGames?: (url: string) => Promise<GameEntry[]>;
  loadCore?: (entry: GameEntry, options: LoadCoreOptions) => Promise<Core>;
  /** Overrides the replay-log fetch; by default `GET /api/replays/<key>`. */
  loadReplay?: (key: string) => Promise<Uint8Array>;
  doc?: Document;
  win?: Window;
  /** Overrides the relay wiring; by default it comes from `VITE_RELAY_*`. */
  netplay?: NetplayEnv;
}

/**
 * Directory URL of a driver's core bundle. build-wasm.sh publishes
 * core/out/<driver>/<core_hash>/, so the loadable dir adds coreVersion to the
 * catalogue's driver-level coreBaseUrl (docs/02).
 */
export function coreDirUrl(entry: GameEntry): string {
  return `${entry.coreBaseUrl}/${entry.coreVersion}`;
}

type CoreLoader = (entry: GameEntry, options: LoadCoreOptions) => Promise<Core>;

/**
 * DEV-only: expose the booted core on `window.__WMA_CORE__` for the T28 spike
 * harness (e2e/spike.e2e.ts). Gated like the T26 input hook so a production
 * bundle cannot be armed from a page; it hands out the same core the page would
 * already run, and never changes the emulation path.
 */
function exposeCoreForSpike(win: Window, loadCore: CoreLoader): CoreLoader {
  return async (entry, options) => {
    const core = await loadCore(entry, options);
    (win as unknown as { __WMA_CORE__?: Core }).__WMA_CORE__ = core;
    return core;
  };
}

/**
 * Attach the viewer's remote A/V stream to a lazily-created `<video>` overlay
 * (T41); detaches/hides on null. Set only by `startApp`.
 */
function createVideoAttacher(container: HTMLElement, doc: Document) {
  let el: HTMLVideoElement | null = null;
  return (stream: MediaStream | null): void => {
    if (stream) {
      if (!el) {
        el = doc.createElement("video");
        el.className = "viewer-video-el";
        el.autoplay = true;
        // The viewer may be running the same core (input replay), which already
        // plays MAME audio; mute the video track to avoid doubling it.
        el.muted = true;
        el.playsInline = true;
        container.append(el);
      }
      el.srcObject = stream;
      el.style.display = "block";
    } else if (el) {
      el.srcObject = null;
      el.style.display = "none";
    }
  };
}

/**
 * Play a stream host's tracks in a full-screen `<video>` (T56). Unlike a
 * viewer, a stream guest runs no core, so this element is also its sound. If
 * the browser blocks sound before a gesture, start muted and unmute on the
 * first key or click. Only that refusal mutes: the second track also ends the
 * first one's `play()`, with an AbortError, and must not silence the game.
 */
export function createStreamPlayer(container: HTMLElement, doc: Document) {
  let el: HTMLVideoElement | null = null;
  const unmute = (): void => {
    if (el) el.muted = false;
    doc.removeEventListener("keydown", unmute);
    doc.removeEventListener("pointerdown", unmute);
  };
  return (track: MediaStreamTrack | null): void => {
    if (!track) {
      unmute();
      el?.remove();
      el = null;
      return;
    }
    if (!el) {
      el = doc.createElement("video");
      el.className = "stream-video";
      el.autoplay = true;
      el.playsInline = true;
      container.prepend(el);
    }
    // One track per kind: a reconnect replaces the old, ended one.
    const kept = ((el.srcObject as MediaStream | null)?.getTracks() ?? []).filter(
      (old) => old.kind !== track.kind,
    );
    el.srcObject = new MediaStream([...kept, track]);
    const video = el;
    void video.play().catch((error: unknown) => {
      if ((error as { name?: unknown } | null)?.name !== "NotAllowedError") return;
      video.muted = true;
      doc.addEventListener("keydown", unmute);
      doc.addEventListener("pointerdown", unmute);
      void video.play().catch(() => {});
    });
  };
}

/** Paint PyroWave frames over the stream's `<video>`, which keeps the sound. */
function createPicturePainter(container: HTMLElement, doc: Document) {
  let el: HTMLCanvasElement | null = null;
  return (image: ImageData | null): void => {
    if (!image) {
      el?.remove();
      el = null;
      return;
    }
    if (!el) {
      el = doc.createElement("canvas");
      el.className = "stream-picture";
      container.prepend(el);
    }
    if (el.width !== image.width || el.height !== image.height) {
      el.width = image.width;
      el.height = image.height;
    }
    el.getContext("2d", { alpha: false, desynchronized: true })?.putImageData(image, 0, 0);
  };
}

/** Default core loader: fixed args, ROM mounted under `-rompath`. */
function browserCoreLoader(entry: GameEntry, options: LoadCoreOptions): Promise<Core> {
  const romPath = "/roms";
  const driver = entry.driver;
  const sessionPath = "/session";
  return loadBrowserCore({
    coreBaseUrl: coreDirUrl(entry),
    romZipUrl: entry.romZipUrl,
    ...(entry.extraRomZips ? { extraRomZips: entry.extraRomZips } : {}),
    driver,
    args: buildMameArgs({ driver, romPath, sessionPath }),
    romPath,
    romZipName: `${driver}.zip`,
    // Live-score addresses/format for this driver (T32b); 404 = none.
    scoreMapUrl: `/static/scoremap/${driver}.json`,
    netplay: options.netplay,
    ...(options.canvas ? { canvas: options.canvas } : {}),
  });
}

/**
 * Default replay-log fetch (T35): read the gzip artifact from the API's replay
 * route (T34), `VITE_API_URL` or `/api/replays`. The gunzip/decode happens in
 * the replay route so this stays a plain fetch.
 */
function browserReplayLoader(): (key: string) => Promise<Uint8Array> {
  const env =
    (import.meta as unknown as { env?: Record<string, string | boolean> }).env ?? {};
  const base =
    typeof env.VITE_API_URL === "string" && env.VITE_API_URL.length > 0
      ? env.VITE_API_URL
      : "/api/replays";
  return async (key: string): Promise<Uint8Array> => {
    const response = await fetch(`${base}/${encodeURIComponent(key)}`);
    if (!response.ok) {
      throw new Error(`replay fetch failed: ${response.status}`);
    }
    return new Uint8Array(await response.arrayBuffer());
  };
}

interface ResumableAudioContext {
  resume(): Promise<void>;
}

type AudioContextCtor = new (...args: unknown[]) => ResumableAudioContext;

/**
 * Browsers start AudioContexts suspended until a user gesture. MAME creates its
 * context during boot (before any click), so capture every context via a Proxy
 * around the constructor and resume them all on the first pointer/key gesture.
 */
export function installAudioUnlock(win: Window): void {
  const target = win as unknown as {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  const contexts = new Set<ResumableAudioContext>();
  let unlocked = false;

  const wrap = (Ctor: AudioContextCtor | undefined): AudioContextCtor | undefined => {
    if (!Ctor) return undefined;
    return new Proxy(Ctor, {
      construct(constructor, args, newTarget) {
        const ctx = Reflect.construct(constructor, args, newTarget) as ResumableAudioContext;
        contexts.add(ctx);
        if (unlocked) void ctx.resume();
        return ctx;
      },
    });
  };

  const Wrapped = wrap(target.AudioContext);
  const WrappedWebkit = wrap(target.webkitAudioContext);
  if (Wrapped) target.AudioContext = Wrapped;
  if (WrappedWebkit) target.webkitAudioContext = WrappedWebkit;

  // A finger on the screen counts as a gesture only once it lifts, so the first
  // `pointerdown` of a phone resumes nothing.
  const resume = (): void => {
    unlocked = true;
    for (const ctx of contexts) void ctx.resume();
  };
  const gestures = ["pointerup", "touchend", "keydown"];
  const unlock = (): void => {
    resume();
    win.removeEventListener("pointerdown", resume);
    for (const type of gestures) win.removeEventListener(type, unlock);
  };
  win.addEventListener("pointerdown", resume);
  for (const type of gestures) win.addEventListener(type, unlock);
}

/** A browser storage if it is usable (private mode / disabled storage throws). */
function usableStorage(open: () => Storage): SessionStorageLike | undefined {
  try {
    const storage = open();
    const probe = "__wma_probe__";
    storage.setItem(probe, "1");
    storage.removeItem(probe);
    return storage;
  } catch {
    return undefined;
  }
}

/** Wire the app to real browser globals and the static catalogue. */
export async function startApp(options: StartOptions = {}): Promise<AppController> {
  const doc = options.doc ?? document;
  const win = options.win ?? window;
  installAudioUnlock(win);
  // Tap MAME's audio into a MediaStream the host can publish (T41); a no-op
  // when the Web Audio APIs are missing.
  const capture = installAudioCapture(win as unknown as AudioCaptureEnv);
  const loadGames = options.loadGames ?? loadCatalogue;
  // e2e hooks (T26/T28) are dev-only: a production bundle must not be armable
  // from a page (a scripted input macro the verifier would replay cleanly, or a
  // page reaching into the core).
  const devEnv = (import.meta as unknown as { env?: { DEV?: boolean } }).env;
  const baseLoadCore = options.loadCore ?? browserCoreLoader;
  const fullscreen = createFullscreen({ target: win, doc });
  const bootCore: CoreLoader = async (entry, coreOptions) => {
    const core = await baseLoadCore(entry, coreOptions);
    fullscreen.enterOnGesture();
    return core;
  };
  const loadCore = devEnv?.DEV === true ? exposeCoreForSpike(win, bootCore) : bootCore;

  const games = await loadGames(options.catalogueUrl ?? "/games.json");

  const appEl = doc.getElementById("app");
  if (!appEl) throw new Error("startApp: missing #app element");
  const rootEl = doc.createElement("div");
  const statusEl = doc.createElement("p");
  statusEl.className = "status";
  appEl.append(rootEl, statusEl);

  // One player per window: its account lives in sessionStorage, and a new window
  // starts with the last account used, from localStorage (T59).
  const tabStorage = usableStorage(() => win.sessionStorage);
  const sharedStorage = usableStorage(() => win.localStorage);
  // The page's language (T: i18n): the persisted choice, or the browser's, and
  // 中文 when neither matches. `<html lang=.. dir=..>` follows it.
  const locale = createLocaleManager(sharedStorage, () => win.navigator.language);
  const paintLocale = (): void => {
    applyLocaleToDoc(doc, locale.get());
    doc.title = translate(locale.get())("app.title");
  };
  paintLocale();
  locale.onChange(paintLocale);
  const fixedToken = tokenFromEnv();
  const session = createSessionStore({
    ...(tabStorage ? { tab: tabStorage } : {}),
    ...(sharedStorage ? { shared: sharedStorage } : {}),
    ...(fixedToken ? { fixedToken } : {}),
  });
  const relayUrl = relayUrlFromEnv();
  const netplay = options.netplay ?? (() => netplayFromEnv(session.get()?.token));
  // e2e input hook (T26): dev-only (see the hooks note above).
  const inputScript = devEnv?.DEV ? readInputScript(win) : undefined;
  const forceRollback =
    devEnv?.DEV === true &&
    (win as { __WMA_TEST_ROLLBACK__?: unknown }).__WMA_TEST_ROLLBACK__ === true;

  // Per-session input wiring (T12): persisted device/button overrides + gamepad
  // hot-plug. Attached here so assignment survives route changes.
  const storage: StorageLike | undefined = sharedStorage;
  const inputSetup = createInputSetup({
    ...(storage ? { storage } : {}),
    gamepads: win.navigator,
    events: win as unknown as GamepadEventTarget,
    keyboard: win,
    // The Controls panel repaints in the chosen language (and re-localizes a
    // pending status line) when the page's language switches.
    t: () => translate(locale.get()),
  });
  const detachGamepads = inputSetup.attach();

  // SDL3's emscripten video backend resolves its canvas by the CSS selector
  // `#canvas` (`document.querySelector`); MAME's WebGL context creation fails
  // without it, so the shared render canvas carries that id.
  const screenEl = withoutOwnFullscreen(doc.createElement("canvas"));
  screenEl.id = "canvas";

  const liveKit = liveKitFactoryFromEnv();

  const controller = createApp({
    games,
    loadCore,
    loadReplay: options.loadReplay ?? browserReplayLoader(),
    env: {
      doc: browserUiDocument(doc),
      root: wrapElement(rootEl),
      status: wrapElement(statusEl),
      locale,
      target: win,
      getHash: () => win.location.hash,
      navigate: (href) => {
        win.location.hash = href;
      },
      reload: () => win.location.reload(),
      scheduler: browserScheduler(),
      keyboard: win,
      gamepads: win.navigator,
      inputSetup,
      visibility: {
        hidden: () => doc.hidden,
        onChange: (listener) => {
          doc.addEventListener("visibilitychange", listener);
          return () => doc.removeEventListener("visibilitychange", listener);
        },
      },
      screen: screenEl,
      touchScreen: createTouchScreen(appEl, screenEl, sharedStorage),
      touchDevice: () => win.matchMedia("(pointer: coarse)").matches,
      liveKit,
      getAudioStream: () => capture.getAudioStream(),
      attachVideo: createVideoAttacher(appEl, doc),
      playStream: createStreamPlayer(appEl, doc),
      ...("Worker" in win && "OffscreenCanvas" in win
        ? {
            createStreamPicture: () =>
              createPicture({
                source: () => screenEl,
                paint: createPicturePainter(appEl, doc),
                now: () => performance.now(),
              }),
          }
        : {}),
      netplay,
      arcade: {
        session,
        client: createArcadeClient({
          relayHttpUrl: relayUrl ? httpBase(relayUrl) : undefined,
        }),
        every: (ms, task) => {
          const timer = setInterval(() => {
            if (!doc.hidden) task();
          }, ms);
          return () => clearInterval(timer);
        },
      },
      newRoomId,
      onPageHide: (listener) => {
        win.addEventListener("pagehide", listener);
        return () => win.removeEventListener("pagehide", listener);
      },
      ...(inputScript ? { inputScript } : {}),
      ...(forceRollback ? { forceRollback: true } : {}),
      ...(devEnv?.DEV === true ? { devOverlay: true } : {}),
    },
  });
  return {
    destroy: () => {
      detachGamepads();
      fullscreen.destroy();
      controller.destroy();
    },
  };
}

interface PageEnv {
  env: Record<string, string | boolean>;
  loc: { protocol?: string; hostname?: string; host?: string; search?: string } | undefined;
}

function pageEnv(): PageEnv {
  return {
    env: (import.meta as unknown as { env?: PageEnv["env"] }).env ?? {},
    loc: (globalThis as { location?: PageEnv["loc"] }).location,
  };
}

/** Version of this page's code; `pnpm arcade` sets it (T80). */
function pageVersion(): string {
  const { env } = pageEnv();
  return typeof env.VITE_WMA_VERSION === "string" ? env.VITE_WMA_VERSION : "unknown";
}

/**
 * Where the relay is: `VITE_RELAY_URL`, or port 8787 on the machine that serves
 * the page, so other computers on the LAN work too. A page on https reaches it
 * through the same web server at `/ws` (docs/06).
 */
export function relayUrlFromEnv(): string | undefined {
  const { env, loc } = pageEnv();
  if (typeof env.VITE_RELAY_URL === "string" && env.VITE_RELAY_URL) return env.VITE_RELAY_URL;
  if (!loc?.hostname) return undefined;
  return loc.protocol === "https:" ? `wss://${loc.host}/ws` : `ws://${loc.hostname}:8787/ws`;
}

/**
 * A token that comes with the page instead of an account: `VITE_RELAY_TOKEN`, or
 * in dev a `?token=` query param (the e2e tests). Normally there is none and the
 * player signs in on the lobby page (T59).
 */
function tokenFromEnv(): string | undefined {
  const { env, loc } = pageEnv();
  const fixed = relayConfigFromEnv({
    ...(typeof env.VITE_RELAY_URL === "string" ? { VITE_RELAY_URL: env.VITE_RELAY_URL } : {}),
    ...(typeof env.VITE_RELAY_TOKEN === "string" ? { VITE_RELAY_TOKEN: env.VITE_RELAY_TOKEN } : {}),
  })?.token;
  const query = env.DEV && loc?.search ? new URLSearchParams(loc.search).get("token") : null;
  return fixed ?? (query || undefined);
}

/** Netplay wiring for `token`'s player; undefined when nobody is signed in. */
export function netplayFromEnv(
  token: string | undefined = tokenFromEnv(),
): NetplayEnv | undefined {
  const relayUrl = relayUrlFromEnv();
  if (!relayUrl || !token) return undefined;
  return {
    relayUrl,
    token,
    iceServers: defaultIceServers(),
    socketFactory: browserWebSocketFactory(),
    factory: browserRtcFactory(),
  };
}
