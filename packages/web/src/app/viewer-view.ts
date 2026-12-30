import type { ViewNode } from "../ui/view";
import type { Translate } from "../i18n";

/**
 * Viewer overlay (T31). Returns a plain `ViewNode` tree from a snapshot of the
 * viewer's status and the seated roster; the app renders it and maps Leave back
 * to navigation. DOM-free, so it is unit-tested without a browser, matching
 * `lobby-view.ts`.
 */

export interface ViewerPlayer {
  slot: number;
  name: string;
}

export interface ViewerViewState {
  status:
    | "connecting"
    | "buffering"
    | "playing"
    | "ended"
    | "disconnected";
  players: readonly ViewerPlayer[];
  /** The host is sharing A/V and we have a live video stream (T41). */
  video: boolean;
}

export interface ViewerViewOptions {
  onLeave: () => void;
  /** Bound to the page's locale; missing keys fall back to English. */
  t: Translate;
}

function statusText(status: ViewerViewState["status"], t: Translate): string {
  switch (status) {
    case "connecting":
      return t("viewer.connecting");
    case "buffering":
      return t("viewer.buffering");
    case "playing":
      return t("viewer.liveStatus");
    case "ended":
      return t("viewer.ended");
    case "disconnected":
      return t("viewer.reconnecting");
  }
}

function playerRow(player: ViewerPlayer): ViewNode {
  return {
    tag: "li",
    className: "viewer-slot",
    children: [
      { tag: "span", className: "viewer-slot__id", text: `P${player.slot + 1}` },
      { tag: "span", className: "viewer-slot__name", text: player.name },
    ],
  };
}

export function buildViewer(
  state: ViewerViewState,
  options: ViewerViewOptions,
): ViewNode {
  const { t } = options;
  const headChildren: ViewNode[] = [
    { tag: "h2", className: "viewer-title", text: t("viewer.live") },
    {
      tag: "span",
      className: `viewer-status ${state.status}`,
      text: statusText(state.status, t),
    },
  ];
  if (state.video) {
    headChildren.push({ tag: "span", className: "viewer-video", text: t("viewer.video") });
  }
  return {
    tag: "aside",
    className: "viewer",
    children: [
      {
        tag: "div",
        className: "viewer-head",
        children: headChildren,
      },
      {
        tag: "div",
        className: "viewer-players",
        children: [
          { tag: "div", className: "viewer-label", text: t("viewer.players") },
          {
            tag: "ul",
            className: "viewer-slots",
            children:
              state.players.length > 0
                ? state.players.map(playerRow)
                : [{ tag: "li", className: "viewer-empty", text: t("viewer.waitingPlayers") }],
          },
        ],
      },
      {
        tag: "div",
        className: "viewer-controls",
        children: [
          {
            tag: "button",
            className: "btn ghost leave",
            text: t("viewer.leave"),
            onClick: options.onLeave,
          },
        ],
      },
    ],
  };
}
