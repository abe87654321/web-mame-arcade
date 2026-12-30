import { describe, expect, it, vi } from "vitest";
import type { LobbyState } from "../netplay/match";
import type { ViewNode } from "../ui/view";
import { buildLobby, type LobbyViewOptions } from "./lobby-view";
import { translate } from "../i18n";

function find(node: ViewNode, className: string): ViewNode | undefined {
  if (node.className?.split(" ").includes(className)) return node;
  for (const child of node.children ?? []) {
    const found = find(child, className);
    if (found) return found;
  }
  return undefined;
}

function findAll(node: ViewNode, className: string): ViewNode[] {
  const out: ViewNode[] = [];
  if (node.className?.split(" ").includes(className)) out.push(node);
  for (const child of node.children ?? []) out.push(...findAll(child, className));
  return out;
}

function state(overrides: Partial<LobbyState> = {}): LobbyState {
  return {
    roomStatus: "waiting",
    isHost: true,
    canStart: false,
    video: false,
    paused: false,
    players: [
      { slot: 0, name: "You", host: true, self: true, connected: true, ready: false },
      { slot: 1, name: "Ryu", host: false, self: false, connected: true, ready: false },
    ],
    ...overrides,
  };
}

function options(overrides: Partial<LobbyViewOptions> = {}) {
  return {
    title: "Gridlee",
    seats: 2,
    docked: false,
    menuOpen: false,
    onToggleMenu: vi.fn(),
    onStart: vi.fn(),
    onSetReady: vi.fn(),
    onLeave: vi.fn(),
    onWatch: vi.fn(),
    t: translate("en"),
    ...overrides,
  };
}

describe("buildLobby", () => {
  it("renders one slot row per player with name, host and self markers", () => {
    const tree = buildLobby(state(), options());
    const slots = findAll(tree, "lobby-slot");
    expect(slots).toHaveLength(2);
    expect(slots[0]?.children?.some((c) => c.text === "You")).toBe(true);
    expect(find(tree, "lobby-status")?.text).toBe("Waiting for players");
  });

  it("offers only watching or leaving when the match runs without us (T57)", () => {
    const tree = buildLobby(state({ roomStatus: "started", players: [] }), options());
    expect(find(tree, "lobby-status")?.text).toBe("Match in progress");
    expect(find(tree, "lobby-seats")).toBeUndefined();
    expect(find(tree, "lobby-actions")).toBeUndefined();
    expect(find(tree, "lobby-hint")?.text).toContain("You can watch it");
    expect(find(tree, "watch")).toBeDefined();
    expect(find(tree, "leave")).toBeDefined();
  });

  it("shows a paused badge only while the room is paused (T29)", () => {
    expect(find(buildLobby(state(), options()), "lobby-paused")).toBeUndefined();
    const paused = buildLobby(state({ paused: true }), options());
    expect(find(paused, "lobby-paused")?.text).toBe("Paused");
  });

  it("disables the host start button until canStart", () => {
    const disabled = find(buildLobby(state({ canStart: false }), options()), "start-game");
    expect(disabled?.disabled).toBe(true);
    const enabled = find(buildLobby(state({ canStart: true }), options()), "start-game");
    expect(enabled?.disabled).toBe(false);
  });

  it("shows the start button only to the host", () => {
    const host = buildLobby(state({ isHost: true }), options());
    expect(find(host, "start-game")).toBeDefined();
    const guest = buildLobby(state({ isHost: false }), options());
    expect(find(guest, "start-game")).toBeUndefined();
    expect(find(guest, "lobby-hint")?.text).toContain("host");
  });

  it("toggles ready from the self player's current flag", () => {
    const opts = options();
    const tree = buildLobby(state(), opts);
    const ready = find(tree, "ready-toggle");
    expect(ready?.text).toBe("I'm ready");
    ready?.onClick?.();
    expect(opts.onSetReady).toHaveBeenCalledWith(true);

    const readyNow = buildLobby(
      state({
        players: [
          { slot: 0, name: "You", host: true, self: true, connected: true, ready: true },
        ],
      }),
      options(),
    );
    expect(find(readyNow, "ready-toggle")?.text).toBe("Cancel ready");
  });

  it("calls onStart and onLeave from their buttons", () => {
    const opts = options();
    const tree = buildLobby(state({ canStart: true }), opts);
    find(tree, "start-game")?.onClick?.();
    find(tree, "leave")?.onClick?.();
    expect(opts.onStart).toHaveBeenCalledOnce();
    expect(opts.onLeave).toHaveBeenCalledOnce();
  });

  it("offers a watch link for the room", () => {
    const opts = options();
    find(buildLobby(state(), opts), "watch")?.onClick?.();
    expect(opts.onWatch).toHaveBeenCalledOnce();
    // No watch control when the host has not wired one.
    const bare = buildLobby(state(), options({ onWatch: undefined }));
    expect(find(bare, "watch")).toBeUndefined();
  });

  it("shows the room status", () => {
    const tree = buildLobby(state({ roomStatus: "playing" }), options());
    expect(find(tree, "lobby-status")?.text).toBe("Playing");
    const gone = buildLobby(state({ roomStatus: "disconnected" }), options());
    expect(find(gone, "lobby-status")?.text).toBe("Disconnected");
  });

  it("draws seats without a player as open, in slot order", () => {
    const guest = { slot: 1, name: "Ryu", host: true, self: true, connected: true, ready: false };
    const tree = buildLobby(state({ players: [guest] }), options());
    const seats = findAll(tree, "seat");
    expect(seats.map((seat) => find(seat, "seat-id")?.text)).toEqual(["P1", "P2"]);
    expect(seats.map((seat) => find(seat, "seat-name")?.text)).toEqual(["Open seat", "Ryu"]);
    // Only occupied seats count as lobby slots.
    expect(findAll(tree, "lobby-slot")).toHaveLength(1);
  });

  it("shows every player even beyond the expected seats", () => {
    const third = { slot: 2, name: "Ken", host: false, self: false, connected: true, ready: false };
    const tree = buildLobby(state({ players: [...state().players, third] }), options());
    expect(findAll(tree, "lobby-slot")).toHaveLength(3);
  });

  it("explains to the host why the game cannot start yet", () => {
    expect(find(buildLobby(state({ canStart: false }), options()), "lobby-hint")?.text).toContain(
      "ready",
    );
    expect(find(buildLobby(state({ canStart: true }), options()), "lobby-hint")).toBeUndefined();
  });

  it("says when everyone is ready", () => {
    const players = state().players.map((player) => ({ ...player, ready: true }));
    expect(find(buildLobby(state({ players }), options()), "lobby-status")?.text).toBe(
      "Everyone is ready",
    );
    // Not for a host alone in the room.
    const alone = buildLobby(state({ players: players.slice(0, 1) }), options());
    expect(find(alone, "lobby-status")?.text).toBe("Waiting for players");
  });

  it("collapses into a menu button once docked", () => {
    expect(find(buildLobby(state(), options()), "lobby-menu")).toBeUndefined();

    const opts = options({ docked: true });
    const closed = buildLobby(state({ roomStatus: "playing" }), opts);
    expect(closed.className).toBe("lobby-room docked");
    const menu = find(closed, "lobby-menu");
    expect(menu?.text).toBe("Playing");
    menu?.onClick?.();
    expect(opts.onToggleMenu).toHaveBeenCalledOnce();

    const open = buildLobby(
      state({ roomStatus: "playing" }),
      options({ docked: true, menuOpen: true }),
    );
    expect(open.className).toBe("lobby-room docked open");
    expect(find(open, "leave")).toBeDefined();
  });

  it("offers start and ready only before the match", () => {
    const tree = buildLobby(state({ roomStatus: "playing" }), options({ docked: true }));
    expect(find(tree, "start-game")).toBeUndefined();
    expect(find(tree, "ready-toggle")).toBeUndefined();
  });

  it("offers the host a video toggle only while playing (T41)", () => {
    const opts = { ...options(), onToggleVideo: vi.fn() };
    const off = find(
      buildLobby(state({ roomStatus: "playing", video: false }), opts),
      "video-toggle",
    );
    expect(off?.text).toBe("Share video");
    off?.onClick?.();
    expect(opts.onToggleVideo).toHaveBeenCalledWith(true);

    const on = find(
      buildLobby(state({ roomStatus: "playing", video: true }), opts),
      "video-toggle",
    );
    expect(on?.text).toBe("Stop video");
    on?.onClick?.();
    expect(opts.onToggleVideo).toHaveBeenLastCalledWith(false);
  });

  it("says when the players no longer see the same game (T71)", () => {
    const docked = { ...options(), docked: true };
    const fine = buildLobby(state({ roomStatus: "playing" }), docked);
    expect(find(fine, "sync-lost")).toBeUndefined();
    const lost = buildLobby(state({ roomStatus: "playing", syncLost: true }), docked);
    expect(find(lost, "lobby-menu")?.text).toBe("Out of sync");
    expect(JSON.stringify(lost)).toContain("no longer see the same game");
  });

  it("explains why sharing video did not work (T57)", () => {
    const opts = { ...options(), onToggleVideo: vi.fn() };
    const none = buildLobby(state({ roomStatus: "playing", videoError: "unavailable" }), opts);
    expect(find(none, "video-toggle")).toBeUndefined();
    expect(JSON.stringify(none)).toContain("needs a LiveKit server");
    const failed = buildLobby(state({ roomStatus: "playing", videoError: "failed" }), opts);
    expect(find(failed, "video-toggle")?.text).toBe("Share video");
    expect(JSON.stringify(failed)).toContain("Could not connect to the video server");
  });

  it("hides the video toggle from guests, pre-game and without a handler", () => {
    const opts = { ...options(), onToggleVideo: vi.fn() };
    expect(
      find(buildLobby(state({ isHost: false, roomStatus: "playing" }), opts), "video-toggle"),
    ).toBeUndefined();
    // Waiting / ended rooms: the relay would reject the toggle.
    expect(
      find(buildLobby(state({ roomStatus: "waiting" }), opts), "video-toggle"),
    ).toBeUndefined();
    expect(
      find(buildLobby(state({ roomStatus: "ended" }), opts), "video-toggle"),
    ).toBeUndefined();
    expect(
      find(buildLobby(state({ roomStatus: "playing" }), options()), "video-toggle"),
    ).toBeUndefined();
  });
});
