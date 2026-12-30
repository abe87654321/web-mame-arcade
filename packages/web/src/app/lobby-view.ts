import type { LobbyState } from "../netplay/match";
import type { ViewNode } from "../ui/view";
import type { Translate } from "../i18n";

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
  /** Bound to the page's locale; missing keys fall back to English. */
  t: Translate;
}

function statusText(state: LobbyState, t: Translate): string {
  switch (state.roomStatus) {
    case "waiting":
      if (state.players.length === 0) return t("lobby.connecting");
      return state.players.length > 1 && state.players.every((p) => p.connected && p.ready)
        ? t("lobby.everyoneReady")
        : t("lobby.waitingPlayers");
    case "playing":
      return t("lobby.playing");
    case "started":
      return t("lobby.inProgress");
    case "ended":
      return t("lobby.ended");
    case "disconnected":
      return t("lobby.disconnected");
  }
}

function seat(player: LobbyState["players"][number], t: Translate): ViewNode {
  // Three lamp states: lit (ready), dark (connected, not ready), amber (connecting).
  const ready = player.ready
    ? { className: "ready on", text: t("lobby.ready") }
    : player.connected
      ? { className: "ready off", text: t("lobby.notReady") }
      : { className: "ready off connecting", text: t("lobby.connectingSeat") };

  const classes = ["seat", "lobby-slot"];
  if (player.self) classes.push("self");
  if (!player.connected) classes.push("connecting");

  const role = [player.host ? t("lobby.host") : "", player.self ? t("lobby.you") : ""]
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
function openSeat(slot: number, t: Translate): ViewNode {
  return {
    tag: "li",
    className: "seat seat-open",
    children: [
      { tag: "span", className: "seat-id", text: `P${slot + 1}` },
      { tag: "span", className: "seat-name", text: t("lobby.openSeat") },
    ],
  };
}

/** Occupied and open seats in slot order. */
function seatList(state: LobbyState, seats: number, t: Translate): ViewNode[] {
  const count = Math.max(seats, ...state.players.map((player) => player.slot + 1));
  return Array.from({ length: count }, (_, slot) => {
    const player = state.players.find((p) => p.slot === slot);
    return player ? seat(player, t) : openSeat(slot, t);
  });
}

/** Why the match cannot start yet, or what the guest is waiting for. */
function hintText(state: LobbyState, t: Translate): string | undefined {
  if (state.players.length === 0) return undefined;
  if (!state.isHost) return t("lobby.hostStarts");
  if (!state.canStart) return t("lobby.waitingForOthers");
  return undefined;
}

/** Why "Share video" did not work (T57). */
function videoHint(state: LobbyState, t: Translate): string | undefined {
  switch (state.videoError) {
    case "unavailable":
      return t("lobby.videoUnavailable");
    case "failed":
      return t("lobby.videoFailed");
    default:
      return undefined;
  }
}

export function buildLobby(state: LobbyState, options: LobbyViewOptions): ViewNode {
  const { t } = options;
  const self = state.players.find((player) => player.self);
  const actions: ViewNode[] = [];
  const links: ViewNode[] = [];
  const waiting = state.roomStatus === "waiting";

  // Starting and readying up only mean something before the match.
  if (waiting && state.isHost) {
    actions.push({
      tag: "button",
      className: "start-game primary",
      text: t("lobby.startGame"),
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
      text: self.ready ? t("lobby.cancelReady") : t("lobby.imReady"),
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
      text: state.video ? t("lobby.stopVideo") : t("lobby.shareVideo"),
      onClick: () => options.onToggleVideo?.(!state.video),
    });
  }

  if (options.onWatch) {
    links.push({
      tag: "button",
      className: "watch",
      text: t("lobby.watchInstead"),
      onClick: options.onWatch,
    });
  }
  links.push({
    tag: "button",
    className: "leave",
    text: t("lobby.leaveRoom"),
    onClick: options.onLeave,
  });

  // We have no seat in a match that runs without us, nor know who plays (T57).
  const outside = state.roomStatus === "started";
  const hint = outside
    ? t("lobby.startedWithoutYou")
    : waiting
      ? hintText(state, t)
      : videoHint(state, t);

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
            text: statusText(state, t),
          },
          // A collaborative pause (T29): any player paused the room. Shown
          // alongside the room status so it reads as a distinct condition.
          ...(state.paused
            ? [{ tag: "span" as const, className: "lobby-paused", text: t("lobby.paused") }]
            : []),
        ],
      },
      ...(outside
        ? []
        : [
            { tag: "ul", className: "lobby-seats", children: seatList(state, options.seats, t) },
          ]),
      ...(actions.length > 0
        ? [{ tag: "div", className: "lobby-actions", children: actions }]
        : []),
      ...(state.syncLost
        ? [{ tag: "p", className: "lobby-hint sync-lost", text: t("lobby.syncLost") }]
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
          ? t("lobby.close")
          : state.syncLost
            ? t("lobby.outOfSync")
            : state.paused
              ? t("lobby.paused")
              : statusText(state, t),
        onClick: options.onToggleMenu,
      },
      panel,
    ],
  };
}
