import type { PictureMode, StreamState } from "../netplay/stream";
import type { ViewNode } from "../ui/view";
import type { Translate } from "../i18n";

/**
 * Stream-play overlay (T56). Returns a plain `ViewNode` tree from the stream
 * state; DOM-free so it is unit-tested without a browser, like `viewer-view.ts`
 * whose styles it shares.
 */

export interface StreamViewOptions {
  onLeave: () => void;
  onPicture: (mode: PictureMode) => void;
  /** Bound to the page's locale; missing keys fall back to English. */
  t: Translate;
}

function statusText(state: StreamState, t: Translate): string {
  switch (state.status) {
    case "connecting":
      return t("stream.connecting");
    case "waiting-for-guests":
      return t("stream.waitingGuests");
    case "waiting-for-host":
      return t("stream.waitingHost");
    case "playing":
      return state.role === "host"
        ? t("stream.hosting")
        : state.role === "watcher"
          ? t("stream.watching")
          : t("stream.streaming");
    case "disconnected":
      return t("stream.disconnected");
  }
}

function delayText(delay: NonNullable<StreamState["delay"]>, t: Translate): string {
  const ms = (value: number | null): string =>
    value === null ? "—" : `${Math.round(value)} ms`;
  return t("stream.ping", { rtt: ms(delay.rttMs), video: ms(delay.videoMs) });
}

export function buildStream(state: StreamState, options: StreamViewOptions): ViewNode {
  const { t } = options;
  return {
    tag: "aside",
    className: "viewer",
    children: [
      {
        tag: "div",
        className: "viewer-head",
        children: [
          { tag: "h2", className: "viewer-title", text: t("stream.title") },
          { tag: "span", className: "viewer-status", text: statusText(state, t) },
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
                (player.host ? ` · ${t("stream.host")}` : "") +
                (player.self ? ` · ${t("stream.you")}` : ""),
            },
          ],
        })),
      },
      ...(state.delay
        ? [{ tag: "p", className: "stream-delay", text: delayText(state.delay, t) }]
        : []),
      ...(state.role === "watcher"
        ? [
            {
              tag: "p",
              className: "stream-hint",
              text: state.full ? t("stream.full") : t("stream.watchingHint"),
            },
          ]
        : []),
      ...(state.role === "host"
        ? [{ tag: "p", className: "stream-hint", text: t("stream.hostHint") }]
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
                  text: t("stream.picture", {
                    mode:
                      state.picture === "pyrowave"
                        ? t("stream.picturePyrowave")
                        : t("stream.pictureVideo"),
                  }),
                  onClick: () =>
                    options.onPicture(state.picture === "pyrowave" ? "video" : "pyrowave"),
                },
              ]
            : []),
          {
            tag: "button",
            className: "btn ghost leave",
            text: t("stream.leave"),
            onClick: options.onLeave,
          },
        ],
      },
    ],
  };
}
