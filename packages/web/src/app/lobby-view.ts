import type { LobbyState } from "../netplay/match";
import type { ViewNode } from "../ui/view";

/**
 * Lobby overlay view (T27). Returns a plain `ViewNode` tree from a `LobbyState`
 * snapshot; the app renders and re-renders it, and maps the callbacks to the
 * match (start / set ready / leave). Keeping it DOM-free means the whole lobby
 * is unit-tested without a browser, matching `list-view.ts`.
 *
 * It has two layouts. Before a match it is a dialog centred over the game.
 * Once `docked`, it is a small corner button that opens the same panel, so it
 * does not cover the game while people play.
 */

export interface LobbyViewOptions {
  /** Game title for the heading. */
  title: string;
  /** Seats to show; the ones without a player are drawn as open. */
  seats: number;
  /** Collapse into the corner button (a match has started in this room). */
  docked: boolean;
  /** Whether the docked panel is open; ignored in the centred layout. */
  menuOpen: boolean;
  onToggleMenu: () => void;
  onStart: () => void;
  /** Toggle our own ready flag; the view passes the desired next value. */
  onSetReady: (ready: boolean) => void;
  onLeave: () => void;
  /** Open the live viewer link (T31); omitted in tests without one. */
  onWatch?: () => void;
  /** Host toggles the LiveKit A/V fallback (T41); omitted in tests without it. */
  onToggleVideo?: (enabled: boolean) => void;
}

function statusText(state: LobbyState): string {
  switch (state.roomStatus) {
    case "waiting":
      if (state.players.length === 0) return "Connecting";
      return state.players.length > 1 && state.players.every((p) => p.connected && p.ready)
        ? "Everyone is ready"
        : "Waiting for players";
    case "playing":
      return "Playing";
    case "started":
      return "Match in progress";
    case "ended":
      return "Match ended";
    case "disconnected":
      return "Disconnected";
  }
}

function seat(player: LobbyState["players"][number]): ViewNode {
  // Three lamp states: lit (ready), dark (connected, not ready), amber (connecting).
  const ready = player.ready
    ? { className: "ready on", text: "Ready" }
    : player.connected
      ? { className: "ready off", text: "Not ready" }
      : { className: "ready off connecting", text: "Connecting" };

  const classes = ["seat", "lobby-slot"];
  if (player.self) classes.push("self");
  if (!player.connected) classes.push("connecting");

  const role = [player.host ? "Host" : "", player.self ? "You" : ""]
    .filter((label) => label !== "")
    .join(" · ");

  return {
    tag: "li",
    className: classes.join(" "),
    children: [
      { tag: "span", className: "seat-id", text: `P${player.slot + 1}` },
      { tag: "span", className: "seat-name", text: player.name },
      { tag: "span", className: "seat-role", text: role },
      { tag: "span", className: ready.className, text: ready.text },
    ],
  };
}

/** Not a `lobby-slot`: that class marks occupied seats only. */
function openSeat(slot: number): ViewNode {
  return {
    tag: "li",
    className: "seat seat-open",
    children: [
      { tag: "span", className: "seat-id", text: `P${slot + 1}` },
      { tag: "span", className: "seat-name", text: "Open seat" },
    ],
  };
}

/** Occupied and open seats in slot order. */
function seatList(state: LobbyState, seats: number): ViewNode[] {
  const count = Math.max(seats, ...state.players.map((player) => player.slot + 1));
  return Array.from({ length: count }, (_, slot) => {
    const player = state.players.find((p) => p.slot === slot);
    return player ? seat(player) : openSeat(slot);
  });
}

/** Why the match cannot start yet, or what the guest is waiting for. */
function hintText(state: LobbyState): string | undefined {
  if (state.players.length === 0) return undefined;
  if (!state.isHost) return "The host starts the game.";
  if (!state.canStart) return "You can start once every other player is ready.";
  return undefined;
}

/** The players see different games, and it could not be repaired (T71). */
const SYNC_LOST_HINT =
  "The players no longer see the same game, and it could not be repaired. Leave and open a new room. If it happens again, the server's log says why.";

/** Why "Share video" did not work (T57). */
function videoHint(state: LobbyState): string | undefined {
  switch (state.videoError) {
    case "unavailable":
      return "Video sharing needs a LiveKit server, and this relay has none. Friends can still follow the game with \"Watch instead\".";
    case "failed":
      return "Could not connect to the video server. The game itself is not affected.";
    default:
      return undefined;
  }
}

export function buildLobby(state: LobbyState, options: LobbyViewOptions): ViewNode {
  const self = state.players.find((player) => player.self);
  const actions: ViewNode[] = [];
  const links: ViewNode[] = [];
  const waiting = state.roomStatus === "waiting";

  // Starting and readying up only mean something before the match.
  if (waiting && state.isHost) {
    actions.push({
      tag: "button",
      className: "start-game primary",
      text: "Start game",
      disabled: !state.canStart,
      onClick: options.onStart,
    });
  }
  if (waiting && self) {
    // A guest's main action is to get ready; the host's is to start.
    const primary = !state.isHost && !self.ready;
    actions.push({
      tag: "button",
      className: primary ? "ready-toggle primary" : "ready-toggle",
      text: self.ready ? "Cancel ready" : "I'm ready",
      onClick: () => options.onSetReady(!self.ready),
    });
  }

  // The host can share its screen (canvas + MAME audio) via LiveKit (T41), but
  // only once the match is playing — the relay rejects `video.set` otherwise.
  if (
    state.isHost &&
    state.roomStatus === "playing" &&
    state.videoError !== "unavailable" &&
    options.onToggleVideo
  ) {
    actions.push({
      tag: "button",
      className: "video-toggle",
      text: state.video ? "Stop video" : "Share video",
      onClick: () => options.onToggleVideo?.(!state.video),
    });
  }

  if (options.onWatch) {
    links.push({
      tag: "button",
      className: "watch",
      text: "Watch instead",
      onClick: options.onWatch,
    });
  }
  links.push({
    tag: "button",
    className: "leave",
    text: "Leave room",
    onClick: options.onLeave,
  });

  // We have no seat in a match that runs without us, nor know who plays (T57).
  const outside = state.roomStatus === "started";
  const hint = outside
    ? "This match started without you. You can watch it, or leave and start a new room."
    : waiting
      ? hintText(state)
      : videoHint(state);

  const panel: ViewNode = {
    tag: "aside",
    className: "lobby",
    children: [
      {
        tag: "div",
        className: "lobby-head",
        children: [
          { tag: "h2", className: "lobby-title", text: options.title },
          {
            tag: "span",
            className: `lobby-status ${state.roomStatus}`,
            text: statusText(state),
          },
          // A collaborative pause (T29): any player paused the room. Shown
          // alongside the room status so it reads as a distinct condition.
          ...(state.paused
            ? [{ tag: "span" as const, className: "lobby-paused", text: "Paused" }]
            : []),
        ],
      },
      ...(outside
        ? []
        : [{ tag: "ul", className: "lobby-seats", children: seatList(state, options.seats) }]),
      ...(actions.length > 0
        ? [{ tag: "div", className: "lobby-actions", children: actions }]
        : []),
      ...(state.syncLost
        ? [{ tag: "p", className: "lobby-hint sync-lost", text: SYNC_LOST_HINT }]
        : []),
      ...(hint ? [{ tag: "p", className: "lobby-hint", text: hint }] : []),
      { tag: "div", className: "lobby-links", children: links },
    ],
  };

  if (!options.docked) {
    return { tag: "div", className: "lobby-room centered", children: [panel] };
  }

  // The panel stays in the tree while closed; CSS hides it.
  return {
    tag: "div",
    className: options.menuOpen ? "lobby-room docked open" : "lobby-room docked",
    children: [
      {
        tag: "button",
        className: `lobby-menu ${state.syncLost ? "sync-lost" : state.paused ? "paused" : state.roomStatus}`,
        text: options.menuOpen
          ? "Close"
          : state.syncLost
            ? "Out of sync"
            : state.paused
              ? "Paused"
              : statusText(state),
        onClick: options.onToggleMenu,
      },
      panel,
    ],
  };
}
