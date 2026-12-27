import type { PictureMode, StreamState } from "../netplay/stream";
import type { ViewNode } from "../ui/view";

/**
 * Stream-play overlay (T56). Returns a plain `ViewNode` tree from the stream
 * state; DOM-free so it is unit-tested without a browser, like `viewer-view.ts`
 * whose styles it shares.
 */

export interface StreamViewOptions {
  onLeave: () => void;
  onPicture: (mode: PictureMode) => void;
}

function statusText(state: StreamState): string {
  switch (state.status) {
    case "connecting":
      return "connecting";
    case "waiting-for-guests":
      return "hosting · share this page's link";
    case "waiting-for-host":
      return "waiting for the host's video";
    case "playing":
      return state.role === "host" ? "hosting" : state.role === "watcher" ? "watching" : "streaming";
    case "disconnected":
      return "disconnected";
  }
}

function delayText(delay: NonNullable<StreamState["delay"]>): string {
  const ms = (value: number | null): string =>
    value === null ? "—" : `${Math.round(value)} ms`;
  return `ping ${ms(delay.rttMs)} · video ${ms(delay.videoMs)}`;
}

export function buildStream(state: StreamState, options: StreamViewOptions): ViewNode {
  return {
    tag: "aside",
    className: "viewer",
    children: [
      {
        tag: "div",
        className: "viewer-head",
        children: [
          { tag: "h2", className: "viewer-title", text: "Stream play" },
          { tag: "span", className: "viewer-status", text: statusText(state) },
        ],
      },
      {
        tag: "ul",
        className: "viewer-players",
        children: state.players.map((player) => ({
          tag: "li",
          className: "viewer-slot",
          children: [
            { tag: "span", className: "viewer-slot__id", text: `P${player.slot + 1}` },
            {
              tag: "span",
              className: "viewer-slot__name",
              text:
                player.name +
                (player.host ? " · host" : "") +
                (player.self ? " · you" : ""),
            },
          ],
        })),
      },
      ...(state.delay
        ? [{ tag: "p", className: "stream-delay", text: delayText(state.delay) }]
        : []),
      ...(state.role === "watcher"
        ? [
            {
              tag: "p",
              className: "stream-hint",
              text: state.full
                ? "Every seat is taken, so you are watching."
                : "You are watching. Your buttons do nothing here.",
            },
          ]
        : []),
      ...(state.role === "host"
        ? [
            {
              tag: "p",
              className: "stream-hint",
              text: "Keep this tab visible: the game runs here for everyone.",
            },
          ]
        : []),
      {
        tag: "div",
        className: "viewer-controls",
        children: [
          ...(state.picture
            ? [
                {
                  tag: "button",
                  className: "btn ghost picture",
                  text: `Picture: ${state.picture === "pyrowave" ? "PyroWave" : "video"}`,
                  onClick: () =>
                    options.onPicture(state.picture === "pyrowave" ? "video" : "pyrowave"),
                },
              ]
            : []),
          {
            tag: "button",
            className: "btn ghost leave",
            text: "Leave",
            onClick: options.onLeave,
          },
        ],
      },
    ],
  };
}
