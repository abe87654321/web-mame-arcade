import { afterEach, describe, expect, it, vi } from "vitest";
import { BUTTON_BITS, PLAYER_SLOTS } from "@wma/protocol";
import type { Core } from "../core/types";
import type { GameEntry } from "../catalogue";
import type { GamepadsProvider } from "../input/gamepad";
import type { KeyboardTarget } from "../input/keyboard";
import type { UiDocument, UiElement } from "../ui/view";
import type { ArcadeClient } from "./arcade-client";
import { createSessionStore } from "./session";
import { signedToken } from "./test-session";
import {
  createApp,
  coreDirUrl,
  createStreamPlayer,
  installAudioUnlock,
  matchStatusText,
  netplayFromEnv,
  rollbackConfig,
  type AppEnv,
  type NetplayEnv,
} from "./app";
import {
  FakePeerConnection,
  FakeWebSocket,
  fakeRtcFactory,
  fakeSocketFactory,
} from "../netplay/test-fakes";
import { translate } from "../i18n";
import { createLocaleManager } from "../i18n/store";

const entry: GameEntry = {
  driver: "gridlee",
  title: "Gridlee",
  coreVersion: "a".repeat(64),
  mameCommit: "b".repeat(40),
  romHash: "c".repeat(64),
  supportsSave: true,
  netplayMode: "lockstep",
  maxPlayers: 2,
  romLicensed: true,
  coreBaseUrl: "/static/cores/gridlee",
  romZipUrl: "/roms/gridlee.zip",
};

interface FakeElement extends UiElement {
  children: FakeElement[];
  disabled?: boolean;
  listeners: ((event: { preventDefault(): void }) => void)[];
  click(): void;
}

function makeElement(): FakeElement {
  let text: string | null = null;
  const el = {
    className: "",
    children: [] as FakeElement[],
    listeners: [] as ((event: { preventDefault(): void }) => void)[],
    disabled: false,
    get textContent() {
      return text;
    },
    set textContent(value: string | null) {
      text = value;
      if (value !== null) el.children.length = 0;
    },
    append(child: UiElement) {
      el.children.push(child as FakeElement);
    },
    addEventListener(_type: "click", listener: (event: { preventDefault(): void }) => void) {
      el.listeners.push(listener);
    },
    click() {
      for (const listener of el.listeners) listener({ preventDefault() {} });
    },
  } as FakeElement;
  return el;
}

function findByClass(root: FakeElement, className: string): FakeElement | undefined {
  if (root.className.split(" ").includes(className)) return root;
  for (const child of root.children) {
    const found = findByClass(child, className);
    if (found) return found;
  }
  return undefined;
}

function fakeDoc(): UiDocument {
  return { createElement: () => makeElement() };
}

function fakeCore(): Core {
  return {
    load: vi.fn(async () => {}),
    step: vi.fn(),
    save: vi.fn(),
    loadState: vi.fn(),
    hash: vi.fn(),
    readScore: vi.fn(),
    reset: vi.fn(),
    destroy: vi.fn(),
  } as unknown as Core;
}

function fakeClient() {
  return {
    signIn: vi.fn(async () => ""),
    register: vi.fn(async () => ""),
    myGames: vi.fn(async () => []),
    board: vi.fn(async () => []),
    bests: vi.fn(async () => []),
    savePlay: vi.fn(async () => {}),
    rooms: vi.fn(async () => []),
  } satisfies ArcadeClient;
}

interface Harness {
  env: AppEnv;
  root: FakeElement;
  status: FakeElement;
  hash: { value: string };
  fire(): void;
  setHidden(hidden: boolean): void;
  listenerCount(): number;
  loadCore: ReturnType<typeof vi.fn>;
  cores: Core[];
}

function harness(netplay?: NetplayEnv): Harness {
  const doc = fakeDoc();
  const root = makeElement();
  const status = makeElement();
  const hash = { value: "#/" };
  const listeners = new Set<() => void>();
  const cores: Core[] = [];
  const loadCore = vi.fn(async () => {
    const core = fakeCore();
    cores.push(core);
    return core;
  });
  const gamepads: GamepadsProvider = {
    getGamepads: () => Array.from({ length: PLAYER_SLOTS }, () => null),
  };
  const keyboard = {
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as KeyboardTarget;
  const visibilityListeners = new Set<() => void>();
  const visibilityState = { hidden: false };
  // A fixed English locale: the harness asserts the base dictionary's wording.
  const locale = createLocaleManager(
    { getItem: () => "en", setItem: () => {} },
    () => "en",
  );
  const env: AppEnv = {
    doc,
    root,
    status,
    locale,
    visibility: {
      hidden: () => visibilityState.hidden,
      onChange: (listener) => {
        visibilityListeners.add(listener);
        return () => visibilityListeners.delete(listener);
      },
    },
    target: {
      addEventListener: (_type, listener) => {
        listeners.add(listener);
      },
      removeEventListener: (_type, listener) => {
        listeners.delete(listener);
      },
    },
    getHash: () => hash.value,
    navigate: (href) => {
      hash.value = href;
      for (const listener of [...listeners]) listener();
    },
    scheduler: { request: () => 1, cancel: () => {} },
    keyboard,
    gamepads,
    arcade: {
      session: createSessionStore(),
      client: fakeClient(),
      every: () => () => {},
    },
    ...(netplay ? { netplay } : {}),
  };
  return {
    env,
    root,
    status,
    hash,
    loadCore,
    cores,
    fire: () => {
      for (const listener of [...listeners]) listener();
    },
    setHidden: (hidden: boolean) => {
      visibilityState.hidden = hidden;
      for (const listener of [...visibilityListeners]) listener();
    },
    listenerCount: () => listeners.size,
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 16; i++) await Promise.resolve();
}

/** gzip bytes for a replay-log artifact the app will gunzip + decode. */
async function gzipBytes(text: string): Promise<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  const stream = new Blob([new Uint8Array(bytes)])
    .stream()
    .pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** A minimal closed log matching `entry`'s core/ROM/commit identity. */
function replayLog(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    v: 1,
    room: "room1",
    meta: {
      driver: "gridlee",
      core_hash: entry.coreVersion,
      mame_commit: entry.mameCommit,
      rom_hash: entry.romHash,
      dips: {},
      mode: "solo",
    },
    start: {
      frame: 0,
      input_delay: 1,
      players: [{ slot: 0, name: "alice" }],
      start_state_key: null,
    },
    end: { frame: 2, scores: [{ slot: 0, score: 0 }] },
    frames: [[0], [0x10], [0]],
    ...overrides,
  });
}

describe("createApp", () => {
  it("renders the lobby on start", () => {
    const h = harness();
    const app = createApp({ env: h.env, games: [entry], loadCore: h.loadCore });
    expect(h.root.children).toHaveLength(1);
    expect(h.root.children[0]?.className).toBe("arcade");
    app.destroy();
  });

  it("runs a touch game frame by frame, with the touch controls over it (T76)", async () => {
    const touchGame: GameEntry = {
      ...entry,
      driver: "raiden",
      controls: "phone",
    };
    const h = harness();
    const view = {
      settings: { enemySpeed: 1, sensitivity: 1, speed: 1, autoContinue: true },
      show: vi.fn(),
      destroy: vi.fn(),
    };
    const touchScreen = { prepare: vi.fn(), prepareStream: vi.fn(), mount: vi.fn(() => view) };
    h.env.touchScreen = touchScreen;
    h.env.touchDevice = () => true;
    const app = createApp({ env: h.env, games: [entry, touchGame], loadCore: h.loadCore });

    // Other games keep their keyboard and their own clock.
    h.hash.value = "#/game/gridlee";
    h.fire();
    await flush();
    expect(h.loadCore).toHaveBeenLastCalledWith(entry, { netplay: true });
    expect(touchScreen.prepare).not.toHaveBeenCalled();

    h.hash.value = "#/game/raiden";
    h.fire();
    expect(touchScreen.prepare).toHaveBeenCalledOnce();
    await flush();
    expect(h.loadCore).toHaveBeenLastCalledWith(touchGame, { netplay: true });
    expect(touchScreen.mount).toHaveBeenCalledOnce();
    expect(h.status.textContent).toBe("");

    h.hash.value = "#/lobby/raiden";
    h.fire();
    expect(view.destroy).toHaveBeenCalledOnce();
    app.destroy();
  });

  it("gives a phone game the touch controls only alone and on a phone (T76)", async () => {
    const phoneGame: GameEntry = { ...entry, driver: "raiden", controls: "phone" };
    const open = async (phone: boolean, route: string) => {
      const h = harness();
      const view = {
        settings: { enemySpeed: 1, sensitivity: 1, speed: 1, autoContinue: true },
        show: vi.fn(),
        destroy: vi.fn(),
      };
      h.env.touchScreen = { prepare: vi.fn(), prepareStream: vi.fn(), mount: vi.fn(() => view) };
      h.env.touchDevice = () => phone;
      const app = createApp({ env: h.env, games: [phoneGame], loadCore: h.loadCore });
      h.hash.value = route;
      h.fire();
      await flush();
      const mounted = vi.mocked(h.env.touchScreen.mount).mock.calls.length;
      app.destroy();
      return mounted;
    };
    expect(await open(true, "#/game/raiden")).toBe(1);
    expect(await open(false, "#/game/raiden")).toBe(0);
    expect(await open(true, "#/game/raiden/room/abc")).toBe(0);
  });

  it("loads the core and mounts the screen on a play route", async () => {
    const h = harness();
    const app = createApp({ env: h.env, games: [entry], loadCore: h.loadCore });

    h.hash.value = "#/game/gridlee";
    h.fire();
    await flush();

    expect(h.loadCore).toHaveBeenCalledWith(entry, { netplay: true });
    expect(findByClass(h.root, "screen")).toBeDefined();
    // Playing alone has its own way back to the lobby (T59).
    findByClass(h.root, "lobby-menu")!.click();
    expect(h.hash.value).toBe("#/lobby/gridlee");
    h.hash.value = "#/game/gridlee";
    h.fire();
    await flush();
    expect(h.status.textContent).toContain("Gridlee");
    app.destroy();
  });

  it("gives a game played alone the page's own fire key (T78)", async () => {
    const h = harness();
    let tick = (): void => {};
    h.env.scheduler = { request: (next) => ((tick = next), 1), cancel: () => {} };
    let down: ((event: unknown) => void) | undefined;
    h.env.keyboard = {
      addEventListener: (type: string, listener: (event: unknown) => void) => {
        if (type === "keydown") down = listener;
      },
      removeEventListener: () => {},
    } as unknown as KeyboardTarget;
    const app = createApp({ env: h.env, games: [entry], loadCore: h.loadCore });
    h.hash.value = "#/game/gridlee";
    h.fire();
    await flush();
    down!({ code: "KeyZ", preventDefault() {} });
    tick();
    expect(h.cores[0]!.step).toHaveBeenCalledWith(0, [BUTTON_BITS.b1, 0, 0, 0]);
    app.destroy();
  });

  it("still leaves without a page reload when the core throws on exit (T60)", async () => {
    const h = harness();
    const app = createApp({ env: h.env, games: [entry], loadCore: h.loadCore });
    h.hash.value = "#/game/gridlee";
    h.fire();
    await flush();
    vi.mocked(h.cores[0]!.destroy).mockImplementation(() => {
      throw new TypeError("JSMAME.exit is not a function");
    });
    h.hash.value = "#/lobby/gridlee";
    h.fire();
    expect(h.root.children[0]?.className).toBe("arcade");
    app.destroy();
  });

  it("destroys the core when navigating away from play", async () => {
    const h = harness();
    const app = createApp({ env: h.env, games: [entry], loadCore: h.loadCore });

    h.hash.value = "#/game/gridlee";
    h.fire();
    await flush();
    expect(h.cores).toHaveLength(1);

    h.hash.value = "#/";
    h.fire();
    expect(h.cores[0]?.destroy).toHaveBeenCalledOnce();
    app.destroy();
  });

  it("reloads the page after a game, even when the core throws on exit (T57, T60)", async () => {
    const h = harness();
    const reload = vi.fn();
    h.env.reload = reload;
    createApp({ env: h.env, games: [entry], loadCore: h.loadCore });
    h.hash.value = "#/game/gridlee";
    h.fire();
    await flush();
    expect(reload).not.toHaveBeenCalled();
    vi.mocked(h.cores[0]!.destroy).mockImplementation(() => {
      throw new TypeError("JSMAME.exit is not a function");
    });
    h.hash.value = "#/lobby/gridlee";
    h.fire();
    expect(h.cores[0]!.destroy).toHaveBeenCalled();
    expect(reload).toHaveBeenCalledOnce();
    expect(findByClass(h.root, "screen")).toBeUndefined();
  });

  it("clears the status line when leaving a game", async () => {
    const h = harness();
    const app = createApp({ env: h.env, games: [entry], loadCore: h.loadCore });

    h.hash.value = "#/game/gridlee";
    h.fire();
    await flush();
    expect(h.status.textContent).toContain("Gridlee");

    h.hash.value = "#/";
    h.fire();
    expect(h.status.textContent).toBe("");
    app.destroy();
  });

  it("shows a not-found message for an unknown driver", async () => {
    const h = harness();
    const app = createApp({ env: h.env, games: [entry], loadCore: h.loadCore });

    h.hash.value = "#/game/pacman";
    h.fire();
    await flush();

    expect(h.loadCore).not.toHaveBeenCalled();
    expect(h.root.children[0]?.textContent).toContain("Unknown game");
    app.destroy();
  });

  it("joins the named room when a netplay route is configured", async () => {
    const socket = new FakeWebSocket();
    const h = harness({
      relayUrl: "ws://relay.test/ws",
      token: "jwt",
      iceServers: [],
      socketFactory: fakeSocketFactory(socket),
      factory: fakeRtcFactory([]),
    });
    const app = createApp({ env: h.env, games: [entry], loadCore: h.loadCore });

    h.hash.value = "#/game/gridlee/room/abc";
    h.fire();
    await flush();
    socket.open();

    expect(h.loadCore).toHaveBeenCalledWith(entry, { netplay: true });
    expect(socket.sent).toContain(
      JSON.stringify({ t: "room.join", room: "abc", role: "player", token: "jwt" }),
    );
    app.destroy();
    expect(socket.closes).toBe(1);
  });

  it("boots a frozen core and joins as a viewer on a watch route (T31)", async () => {
    const socket = new FakeWebSocket();
    const h = harness({
      relayUrl: "ws://relay.test/ws",
      token: "jwt",
      iceServers: [],
      socketFactory: fakeSocketFactory(socket),
      factory: fakeRtcFactory([]),
    });
    const app = createApp({ env: h.env, games: [entry], loadCore: h.loadCore });

    h.hash.value = "#/game/gridlee/room/abc/watch";
    h.fire();
    await flush();
    socket.open();
    await flush();

    expect(h.loadCore).toHaveBeenCalledWith(entry, { netplay: true });
    expect(socket.sent).toContain(
      JSON.stringify({ t: "room.join", room: "abc", role: "viewer", token: "jwt" }),
    );
    expect(findByClass(h.root, "viewer")).toBeDefined();
    app.destroy();
    expect(socket.closes).toBe(1);
  });

  it("navigates to the watch link from the lobby (T31)", async () => {
    const socket = new FakeWebSocket();
    const pc = new FakePeerConnection();
    const h = harness({
      relayUrl: "ws://relay.test/ws",
      token: "jwt",
      iceServers: [],
      socketFactory: fakeSocketFactory(socket),
      factory: fakeRtcFactory([pc]),
    });
    const app = createApp({ env: h.env, games: [entry], loadCore: h.loadCore });

    h.hash.value = "#/game/gridlee/room/abc";
    h.fire();
    await flush();
    socket.open();
    await flush();
    socket.emitMessage(
      JSON.stringify({
        t: "room.state",
        room: "abc",
        self: 0,
        players: [{ slot: 0, name: "You", ready: false }],
        game: null,
        coreHash: null,
        romHash: null,
        dips: {},
        status: "waiting",
      }),
    );
    await flush();

    findByClass(h.root, "watch")?.click();
    expect(h.hash.value).toBe("#/game/gridlee/room/abc/watch");
    app.destroy();
  });

  it("shows the lobby when an online route has no signed-in player", async () => {
    const h = harness();
    const app = createApp({ env: h.env, games: [entry], loadCore: h.loadCore });

    h.hash.value = "#/game/gridlee/room/abc";
    h.fire();
    await flush();

    expect(findByClass(h.root, "notice")?.textContent).toContain("Sign in");
    app.destroy();
  });

  it("renders the lobby from room.state and starts the game on the host button", async () => {
    const socket = new FakeWebSocket();
    const pc = new FakePeerConnection();
    const h = harness({
      relayUrl: "ws://relay.test/ws",
      token: "jwt",
      iceServers: [],
      socketFactory: fakeSocketFactory(socket),
      factory: fakeRtcFactory([pc]),
    });
    const app = createApp({ env: h.env, games: [entry], loadCore: h.loadCore });

    h.hash.value = "#/game/gridlee/room/abc";
    h.fire();
    await flush();
    socket.open();
    await flush();
    socket.emitMessage(
      JSON.stringify({
        t: "room.state",
        room: "abc",
        self: 0,
        players: [
          { slot: 0, name: "You", ready: false },
          { slot: 1, name: "Ryu", ready: true },
        ],
        game: null,
        coreHash: null,
        romHash: null,
        dips: {},
        status: "waiting",
      }),
    );
    await flush();

    expect(findByClass(h.root, "lobby")).toBeDefined();
    expect(findByClass(h.root, "lobby-slot")).toBeDefined();
    const start = findByClass(h.root, "start-game");
    expect(start?.disabled).toBe(false);

    start?.click();
    expect(socket.sent).toContain(
      JSON.stringify({ t: "game.start", startFrame: 0, inputDelay: 2 }),
    );
    app.destroy();
  });

  // A stream has no game to read, so its auto-fire is ungated, but a computer
  // player of a phone game keeps the left-Ctrl / pad-X toggle (it is absent
  // only in finger mode, as in the play route). Regression: the stream once
  // dropped the toggle for every phone game, so Ctrl/X never fired in Raiden,
  // Tiger-Heli or Gemini Wing.
  async function streamHostAutofire(touchDevice: boolean): Promise<FakeElement> {
    const phoneGame: GameEntry = { ...entry, driver: "raiden", controls: "phone" };
    const socket = new FakeWebSocket();
    const pc = new FakePeerConnection();
    const h = harness({
      relayUrl: "ws://relay.test/ws",
      token: "jwt",
      iceServers: [],
      socketFactory: fakeSocketFactory(socket),
      factory: fakeRtcFactory([pc]),
    });
    const view = {
      settings: { enemySpeed: 1, sensitivity: 1, speed: 1, autoContinue: true },
      show: vi.fn(),
      destroy: vi.fn(),
    };
    if (touchDevice) {
      h.env.touchScreen = { prepare: vi.fn(), prepareStream: vi.fn(), mount: vi.fn(() => view) };
      h.env.touchDevice = () => true;
    }
    const app = createApp({ env: h.env, games: [phoneGame], loadCore: h.loadCore });
    h.hash.value = "#/game/raiden/room/stream-test/stream";
    h.fire();
    await flush();
    socket.open();
    await flush();
    socket.emitMessage(
      JSON.stringify({
        t: "room.state",
        room: "stream-test",
        self: 0,
        players: [{ slot: 0, name: "You", ready: false }],
        game: null,
        coreHash: null,
        romHash: null,
        dips: {},
        status: "waiting",
      }),
    );
    await flush();
    const root = h.root;
    app.destroy();
    return root;
  }

  it("keeps the auto-fire toggle for a computer playing a phone game in a stream", async () => {
    const root = await streamHostAutofire(false);
    expect(findByClass(root, "autofire-indicator")).toBeDefined();
  });

  it("leaves the auto-fire to the finger controls for a phone in a stream", async () => {
    const root = await streamHostAutofire(true);
    expect(findByClass(root, "autofire-indicator")).toBeUndefined();
  });

  it("docks the lobby when the match starts and keeps it docked on disconnect", async () => {
    const socket = new FakeWebSocket();
    const pc = new FakePeerConnection();
    const h = harness({
      relayUrl: "ws://relay.test/ws",
      token: "jwt",
      iceServers: [],
      socketFactory: fakeSocketFactory(socket),
      factory: fakeRtcFactory([pc]),
    });
    const app = createApp({ env: h.env, games: [entry], loadCore: h.loadCore });
    const roomState = (status: string): string =>
      JSON.stringify({
        t: "room.state",
        room: "abc",
        self: 0,
        players: [{ slot: 0, name: "You", ready: false }],
        game: null,
        coreHash: null,
        romHash: null,
        dips: {},
        status,
      });
    const layout = (): string | undefined => findByClass(h.root, "lobby-room")?.className;

    h.hash.value = "#/game/gridlee/room/abc";
    h.fire();
    await flush();
    socket.open();
    await flush();
    socket.emitMessage(roomState("waiting"));
    await flush();
    expect(layout()).toBe("lobby-room centered");

    socket.emitMessage(roomState("playing"));
    await flush();
    expect(layout()).toBe("lobby-room docked");
    findByClass(h.root, "lobby-menu")?.click();
    expect(layout()).toBe("lobby-room docked open");
    findByClass(h.root, "lobby-menu")?.click();
    expect(layout()).toBe("lobby-room docked");

    socket.close();
    await flush();
    expect(findByClass(h.root, "lobby-menu")?.textContent).toBe("Disconnected");
    expect(layout()).toBe("lobby-room docked");
    app.destroy();
  });

  it("returns to the game's lobby when the lobby Leave button is clicked", async () => {
    const socket = new FakeWebSocket();
    const pc = new FakePeerConnection();
    const h = harness({
      relayUrl: "ws://relay.test/ws",
      token: "jwt",
      iceServers: [],
      socketFactory: fakeSocketFactory(socket),
      factory: fakeRtcFactory([pc]),
    });
    const app = createApp({ env: h.env, games: [entry], loadCore: h.loadCore });

    h.hash.value = "#/game/gridlee/room/abc";
    h.fire();
    await flush();
    socket.open();
    await flush();
    socket.emitMessage(
      JSON.stringify({
        t: "room.state",
        room: "abc",
        self: 0,
        players: [{ slot: 0, name: "You", ready: false }],
        game: null,
        coreHash: null,
        romHash: null,
        dips: {},
        status: "waiting",
      }),
    );
    await flush();

    findByClass(h.root, "leave")?.click();

    expect(h.hash.value).toBe("#/lobby/gridlee");
    expect(h.root.children[0]?.className).toBe("arcade");
    app.destroy();
  });

  it("pauses the match when the tab hides and resumes on show (T29)", async () => {
    const socket = new FakeWebSocket();
    const pc = new FakePeerConnection();
    const h = harness({
      relayUrl: "ws://relay.test/ws",
      token: "jwt",
      iceServers: [],
      socketFactory: fakeSocketFactory(socket),
      factory: fakeRtcFactory([pc]),
    });
    const app = createApp({ env: h.env, games: [entry], loadCore: h.loadCore });

    h.hash.value = "#/game/gridlee/room/abc";
    h.fire();
    await flush();
    socket.open();
    await flush();
    socket.emitMessage(
      JSON.stringify({
        t: "room.state",
        room: "abc",
        self: 0,
        players: [{ slot: 0, name: "You", ready: false }],
        game: null,
        coreHash: null,
        romHash: null,
        dips: {},
        status: "waiting",
      }),
    );
    await flush();
    socket.emitMessage(JSON.stringify({ t: "game.start", startFrame: 0, inputDelay: 0 }));
    await flush();

    h.setHidden(true);
    expect(socket.sent).toContain(JSON.stringify({ t: "player.pause", paused: true }));

    h.setHidden(false);
    expect(socket.sent).toContain(JSON.stringify({ t: "player.pause", paused: false }));
    app.destroy();
  });

  it("detaches the router on destroy", () => {
    const h = harness();
    const app = createApp({ env: h.env, games: [entry], loadCore: h.loadCore });
    expect(h.listenerCount()).toBe(1);
    app.destroy();
    expect(h.listenerCount()).toBe(0);
  });
});

describe("matchStatusText", () => {
  it("distinguishes a mid-match lockstep stall from the lobby wait", () => {
    const t = translate("en");
    expect(matchStatusText("waiting", t)).toBe("syncing...");
    expect(matchStatusText("waiting-for-peers", t)).toBe("waiting for players...");
    expect(matchStatusText("running", t)).toBe("playing online");
  });
});

describe("installAudioUnlock", () => {
  it("resumes contexts created before the first gesture", () => {
    const listeners = new Map<string, () => void>();
    const win = {
      addEventListener: (type: string, listener: () => void) => {
        listeners.set(type, listener);
      },
      removeEventListener: (type: string) => {
        listeners.delete(type);
      },
    } as unknown as Window;
    class FakeAudioContext {
      resume = vi.fn(async () => {});
    }
    (win as unknown as { AudioContext: unknown }).AudioContext = FakeAudioContext;

    installAudioUnlock(win);
    const Ctor = (win as unknown as { AudioContext: new () => FakeAudioContext })
      .AudioContext;
    const ctx = new Ctor();

    expect(ctx.resume).not.toHaveBeenCalled();
    listeners.get("pointerdown")?.();
    expect(ctx.resume).toHaveBeenCalledOnce();

    // On a phone only the lifted finger counts, so it has to try once more.
    listeners.get("pointerup")?.();
    expect(ctx.resume).toHaveBeenCalledTimes(2);
    expect(listeners.size).toBe(0);
  });
});

describe("rollbackConfig (T40)", () => {
  it("enables rollback from the catalogue mode", () => {
    expect(
      rollbackConfig({ ...entry, netplayMode: "rollback", rollbackWindow: 4 }, {}),
    ).toEqual({ rollback: true, rollbackWindow: 4 });
  });

  it("does not enable rollback for lockstep games", () => {
    expect(rollbackConfig(entry, {})).toEqual({ rollback: false });
  });

  it("lets the dev/e2e hook force rollback", () => {
    expect(rollbackConfig(entry, { forceRollback: true })).toEqual({
      rollback: true,
    });
  });
});

describe("scores for the lobby (T59)", () => {
  afterEach(() => vi.useRealTimers());

  it("saves the best score of a solo game, from Start until the player leaves", async () => {
    vi.useFakeTimers();
    const h = harness();
    const client = fakeClient();
    const session = createSessionStore();
    session.signIn(signedToken("alice"));
    h.env.arcade = { session, client, every: () => () => {} };
    const frames: (() => void)[] = [];
    h.env.scheduler = { request: (next) => frames.push(next), cancel: () => {} };
    let down: ((event: unknown) => void) | undefined;
    h.env.keyboard = {
      addEventListener: (type: string, listener: (event: unknown) => void) => {
        if (type === "keydown") down = listener;
      },
      removeEventListener: () => {},
    } as unknown as KeyboardTarget;
    const app = createApp({ env: h.env, games: [entry], loadCore: h.loadCore });
    h.hash.value = "#/game/gridlee";
    h.fire();
    await flush();
    vi.mocked(h.cores[0]!.readScore).mockReturnValue(700);
    vi.advanceTimersByTime(3000);
    expect(client.savePlay).not.toHaveBeenCalled();

    down!({ code: "Digit1", preventDefault() {} });
    frames.at(-1)!();
    vi.advanceTimersByTime(3000);
    h.hash.value = "#/";
    h.fire();
    const plays = client.savePlay.mock.calls as unknown as [string, Record<string, unknown>][];
    expect(plays.map(([, play]) => play.score)).toEqual([null, 700]);
    expect(plays[1]![1]).toMatchObject({ driver: "gridlee", mode: "solo", id: plays[0]![1].id });
    app.destroy();
  });

  it("asks a signed-out visitor of a room link to sign in, then opens the room", async () => {
    const socket = new FakeWebSocket();
    const h = harness();
    const session = createSessionStore();
    const client = { ...fakeClient(), signIn: vi.fn(async () => signedToken("bob")) };
    h.env.arcade = { session, client, every: () => () => {} };
    h.env.netplay = () => {
      const token = session.get()?.token;
      return token === undefined
        ? undefined
        : {
            relayUrl: "ws://relay.test/ws",
            token,
            iceServers: [],
            socketFactory: fakeSocketFactory(socket),
            factory: fakeRtcFactory([new FakePeerConnection()]),
          };
    };
    const app = createApp({ env: h.env, games: [entry], loadCore: h.loadCore });
    h.hash.value = "#/game/gridlee/room/abc";
    h.fire();
    expect(findByClass(h.root, "notice")?.textContent).toContain("Sign in");
    expect(h.loadCore).not.toHaveBeenCalled();

    const signIn = findByClass(h.root, "sign-in")!;
    // The fake element fires every listener on click; the form submits.
    signIn.children.find((child) => child.listeners.length > 0)!.click();
    await flush();
    expect(h.loadCore).toHaveBeenCalledWith(entry, { netplay: true });
    app.destroy();
  });
});

describe("netplayFromEnv", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("returns undefined when no relay env is configured", () => {
    expect(netplayFromEnv()).toBeUndefined();
  });

  it("derives the LAN relay URL and dev token from the page", () => {
    vi.stubGlobal("location", {
      hostname: "192.168.3.110",
      search: "?token=dev-jwt",
    });

    const env = netplayFromEnv();

    expect(env?.relayUrl).toBe("ws://192.168.3.110:8787/ws");
    expect(env?.token).toBe("dev-jwt");
  });
});

describe("coreDirUrl", () => {
  it("appends the content-addressed core hash to the driver base URL", () => {
    expect(coreDirUrl(entry)).toBe(`/static/cores/gridlee/${entry.coreVersion}`);
  });
});

describe("live scoreboard overlay (T32)", () => {
  function text(el: FakeElement): string {
    return [el.textContent ?? "", ...el.children.map(text)].join(" ");
  }
  const netplay = () => {
    const socket = new FakeWebSocket();
    const pc = new FakePeerConnection();
    return {
      socket,
      env: {
        relayUrl: "ws://relay.test/ws",
        token: "jwt",
        iceServers: [],
        socketFactory: fakeSocketFactory(socket),
        factory: fakeRtcFactory([pc]),
      } as NetplayEnv,
    };
  };

  it("renders scores on a play route from a relayed score.live", async () => {
    const { socket, env } = netplay();
    const h = harness(env);
    const app = createApp({ env: h.env, games: [entry], loadCore: h.loadCore });

    h.hash.value = "#/game/gridlee/room/abc";
    h.fire();
    await flush();
    socket.open();
    await flush();
    socket.emitMessage(
      JSON.stringify({
        t: "room.state",
        room: "abc",
        self: 0,
        players: [
          { slot: 0, name: "You", ready: false },
          { slot: 1, name: "Ryu", ready: true },
        ],
        game: "gridlee",
        coreHash: "a".repeat(64),
        romHash: "c".repeat(64),
        dips: {},
        status: "playing",
      }),
    );
    await flush();

    socket.emitMessage(
      JSON.stringify({ t: "score.live", player: 1, score: 77, frame: 60 }),
    );
    await flush();

    const board = findByClass(h.root, "scoreboard");
    expect(board).toBeDefined();
    expect(text(board!)).toContain("Ryu");
    expect(text(board!)).toContain("77");
    app.destroy();
  });

  it("renders scores on a watch route from a relayed score.live", async () => {
    const { socket, env } = netplay();
    const h = harness(env);
    const app = createApp({ env: h.env, games: [entry], loadCore: h.loadCore });

    h.hash.value = "#/game/gridlee/room/abc/watch";
    h.fire();
    await flush();
    socket.open();
    await flush();
    socket.emitMessage(
      JSON.stringify({
        t: "viewer.state",
        room: "abc",
        driver: "gridlee",
        coreHash: "a".repeat(64),
        mameCommit: "b".repeat(40),
        romHash: "c".repeat(64),
        dips: {},
        startFrame: 0,
        inputDelay: 2,
        players: [
          { slot: 0, name: "You" },
          { slot: 1, name: "Ryu" },
        ],
        snapshot: null,
        video: false,
      }),
    );
    await flush();

    socket.emitMessage(
      JSON.stringify({ t: "score.live", player: 0, score: 123, frame: 60 }),
    );
    await flush();

    const board = findByClass(h.root, "scoreboard");
    expect(board).toBeDefined();
    expect(text(board!)).toContain("You");
    expect(text(board!)).toContain("123");
    app.destroy();
  });

  it("fetches, verifies and replays a closed log on a replay route (T35)", async () => {
    const h = harness();
    const bytes = await gzipBytes(replayLog());
    const loadReplay = vi.fn(async () => bytes);
    const app = createApp({
      env: h.env,
      games: [entry],
      loadCore: h.loadCore,
      loadReplay,
    });

    h.hash.value = "#/game/gridlee/replay/match%2Froom1%2Flog.json.gz";
    h.fire();
    await vi.waitFor(() => expect(text(h.root)).toContain("alice"));

    expect(findByClass(h.root, "replay")).toBeDefined();
    expect(loadReplay).toHaveBeenCalledWith("match/room1/log.json.gz");
    expect(h.loadCore).toHaveBeenCalledWith(entry, { netplay: true });

    app.destroy();
    expect(h.cores[0]?.destroy).toHaveBeenCalledOnce();
  });

  it.each(["core_hash", "rom_hash", "mame_commit"] as const)(
    "refuses a replay whose %s does not match the catalogue (T35)",
    async (field) => {
      const h = harness();
      const value = field === "mame_commit" ? "d".repeat(40) : "d".repeat(64);
      const bytes = await gzipBytes(
        replayLog({
          meta: {
            driver: "gridlee",
            core_hash: entry.coreVersion,
            mame_commit: entry.mameCommit,
            rom_hash: entry.romHash,
            dips: {},
            mode: "solo",
            [field]: value,
          },
        }),
      );
      const app = createApp({
        env: h.env,
        games: [entry],
        loadCore: h.loadCore,
        loadReplay: async () => bytes,
      });

      h.hash.value = "#/game/gridlee/replay/key";
      h.fire();
      await vi.waitFor(() =>
        expect(findByClass(h.root, "replay-error")).toBeDefined(),
      );

      expect(h.loadCore).not.toHaveBeenCalled();
      app.destroy();
    },
  );

  it("shows an error for a malformed replay artifact (T35)", async () => {
    const h = harness();
    const app = createApp({
      env: h.env,
      games: [entry],
      loadCore: h.loadCore,
      loadReplay: async () => new Uint8Array([1, 2, 3]),
    });

    h.hash.value = "#/game/gridlee/replay/key";
    h.fire();
    await vi.waitFor(() =>
      expect(findByClass(h.root, "replay-error")).toBeDefined(),
    );

    expect(h.loadCore).not.toHaveBeenCalled();
    app.destroy();
  });

  it("shows an error when replay loading is not configured (T35)", async () => {
    const h = harness();
    const app = createApp({ env: h.env, games: [entry], loadCore: h.loadCore });

    h.hash.value = "#/game/gridlee/replay/key";
    h.fire();
    await flush();

    expect(findByClass(h.root, "replay-error")).toBeDefined();
    expect(h.loadCore).not.toHaveBeenCalled();
    app.destroy();
  });
});

describe("createStreamPlayer", () => {
  class FakeStream {
    constructor(private readonly tracks: unknown[]) {}
    getTracks(): unknown[] {
      return this.tracks;
    }
  }
  const track = (kind: string) => ({ kind }) as MediaStreamTrack;

  function setup(refusal: string) {
    vi.stubGlobal("MediaStream", FakeStream);
    const video = {
      muted: false,
      srcObject: null,
      play: vi.fn(() => Promise.reject(Object.assign(new Error("no"), { name: refusal }))),
      remove: vi.fn(),
    };
    const doc = new EventTarget();
    Object.assign(doc, { createElement: () => video });
    const play = createStreamPlayer(
      { prepend: () => {} } as unknown as HTMLElement,
      doc as unknown as Document,
    );
    return { video, doc, play };
  }
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the sound on when the second track interrupts the first", async () => {
    const { video, play } = setup("AbortError");
    play(track("video"));
    play(track("audio"));
    await Promise.resolve();
    await Promise.resolve();
    expect(video.muted).toBe(false);
  });

  it("mutes until a key when the browser blocks sound", async () => {
    const { video, doc, play } = setup("NotAllowedError");
    play(track("video"));
    await Promise.resolve();
    await Promise.resolve();
    expect(video.muted).toBe(true);
    doc.dispatchEvent(new Event("keydown"));
    expect(video.muted).toBe(false);
  });
});
