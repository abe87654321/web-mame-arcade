import type { ViewNode } from "../ui/view";
import type { Translate } from "../i18n";

/**
 * Replay overlay (T35). Returns a plain `ViewNode` tree from a snapshot of the
 * replay's status and progress; the app renders it and maps the controls back to
 * the replay controller. DOM-free, so it is unit-tested without a browser,
 * matching `viewer-view.ts`.
 */

export type ReplayViewStatus =
  | "loading"
  | "playing"
  | "paused"
  | "ended"
  | "error";

export interface ReplayViewPlayer {
  slot: number;
  name: string;
}

export interface ReplayViewState {
  status: ReplayViewStatus;
  /** The game the replay belongs to (from the route/log). */
  driver: string;
  /** Frames stepped so far (the next frame to step). */
  frame: number;
  /** The log's last frame, inclusive. */
  endFrame: number;
  players: readonly ReplayViewPlayer[];
  /** Present when `status === "error"`. */
  error?: string;
}

export interface ReplayViewOptions {
  onPause: () => void;
  onResume: () => void;
  onRestart: () => void;
  onLeave: () => void;
  /** Bound to the page's locale; missing keys fall back to English. */
  t: Translate;
}

function statusText(status: ReplayViewStatus, t: Translate): string {
  switch (status) {
    case "loading":
      return t("replay.loading");
    case "playing":
      return t("replay.playing");
    case "paused":
      return t("replay.paused");
    case "ended":
      return t("replay.ended");
    case "error":
      return t("replay.error");
  }
}

function playerRow(player: ReplayViewPlayer): ViewNode {
  return {
    tag: "li",
    className: "replay-slot",
    children: [
      { tag: "span", className: "replay-slot__id", text: `P${player.slot + 1}` },
      { tag: "span", className: "replay-slot__name", text: player.name },
    ],
  };
}

export function buildReplay(
  state: ReplayViewState,
  options: ReplayViewOptions,
): ViewNode {
  const paused = state.status === "paused";
  // `frame` is the next frame to step, so clamp the display to the last one and
  // disable the playback controls until a replay actually exists.
  const shownFrame = Math.min(state.frame, state.endFrame);
  const idle = state.status === "loading" || state.status === "error";
  // Pause is meaningless once the match has ended; restart stays available.
  const pauseDisabled = idle || state.status === "ended";
  const { t } = options;
  const children: ViewNode[] = [
    {
      tag: "div",
      className: "replay-head",
      children: [
        { tag: "h2", className: "replay-title", text: t("replay.title", { driver: state.driver }) },
        {
          tag: "span",
          className: `replay-status ${state.status}`,
          text: statusText(state.status, t),
        },
      ],
    },
    {
      tag: "div",
      className: "replay-players",
      children: [
        { tag: "div", className: "replay-label", text: t("replay.players") },
        {
          tag: "ul",
          className: "replay-slots",
          children:
            state.players.length > 0
              ? state.players.map(playerRow)
              : [{ tag: "li", className: "replay-empty", text: t("replay.noPlayers") }],
        },
      ],
    },
    {
      tag: "div",
      className: "replay-progress",
      text: `${shownFrame} / ${state.endFrame}`,
    },
  ];
  if (state.status === "error") {
    children.push({
      tag: "p",
      className: "replay-error",
      text: state.error ?? t("replay.failedLoad"),
    });
  }
  children.push({
    tag: "div",
    className: "replay-controls",
    children: [
      {
        tag: "button",
        className: "btn replay-pause",
        text: paused ? t("replay.resume") : t("replay.pause"),
        disabled: pauseDisabled,
        onClick: paused ? options.onResume : options.onPause,
      },
      {
        tag: "button",
        className: "btn replay-restart",
        text: t("replay.restart"),
        disabled: idle,
        onClick: options.onRestart,
      },
      {
        tag: "button",
        className: "btn ghost leave",
        text: t("replay.leave"),
        onClick: options.onLeave,
      },
    ],
  });
  return { tag: "aside", className: "replay", children };
}
