import type { PeerMetrics } from "../netplay/metrics";
import { GAME_FRAME_MS } from "../netplay/pacer";
import type { PerfSnapshot } from "../netplay/perf";
import type { ViewNode } from "../ui/view";
import type { Translate } from "../i18n";

/**
 * Dev netplay overlay (T28). Returns a plain `ViewNode` tree from a metrics
 * snapshot; the app renders it (only in a Dev build) over the canvas. DOM-free
 * so it is unit-tested without a browser, matching `lobby-view.ts`.
 */

export interface NetplayOverlayState {
  /** Frame the snapshot was taken at. */
  frame: number;
  /** Client status text (e.g. "playing online", "syncing..."). */
  status: string;
  /** Local frames whose send time was recorded (RTT sample pool). */
  framesSent: number;
  /** Felt button delay in frames (T55). */
  inputLeadFrames?: number;
  /** Tick/rAF telemetry, when a DEV meter is attached (T54). */
  perf?: PerfSnapshot;
  peers: readonly PeerMetrics[];
}

function ms(value: number | null): string {
  return value === null ? "—" : `${Math.round(value)}ms`;
}

function peerRow(peer: PeerMetrics): ViewNode {
  return {
    tag: "li",
    className: "netplay-peer",
    children: [
      { tag: "span", className: "netplay-peer__id", text: `P${peer.slot + 1}` },
      {
        tag: "span",
        className: "netplay-peer__rtt",
        text: `rtt(ack) ${ms(peer.rttMs)}`,
      },
      {
        tag: "span",
        className: "netplay-peer__jitter",
        text: `jit ${ms(peer.jitterMs)}`,
      },
      {
        tag: "span",
        className: "netplay-peer__loss",
        text: `lost ${peer.lost}/${peer.received}`,
      },
      {
        tag: "span",
        className: "netplay-peer__src",
        text: `p2p ${peer.p2p} (g${peer.p2pGaps}) · relay ${peer.relay} (g${peer.relayGaps})`,
      },
      {
        tag: "span",
        className: "netplay-peer__dup",
        text: `dup ${peer.duplicates}`,
      },
    ],
  };
}

export function buildNetplayOverlay(state: NetplayOverlayState, t: Translate): ViewNode {
  const perfRows: ViewNode[] = state.perf
    ? [
        {
          tag: "div",
          className: "netplay-perf",
          children: [
            {
              tag: "span",
              className: "netplay-fps",
              text: `fps ${Math.round(state.perf.raf.fps)} · gap ${Math.round(
                state.perf.raf.longestGapMs,
              )}ms`,
            },
            {
              tag: "span",
              className: "netplay-tick",
              text: `tick ${Math.round(state.perf.tick.meanMs)}ms (p95 ${Math.round(
                state.perf.tick.p95Ms,
              )}, max ${Math.round(state.perf.tick.maxMs)})`,
            },
            {
              tag: "span",
              className: "netplay-outside",
              text: `outside core ${Math.round(
                state.perf.outsideCoreMs ?? 0,
              )}ms (${Math.round(state.perf.outsideCorePct ?? 0)}%)`,
            },
          ],
        },
      ]
    : [];
  return {
    tag: "aside",
    className: "netplay-overlay",
    children: [
      {
        tag: "div",
        className: "netplay-head",
        children: [
          { tag: "span", className: "netplay-title", text: t("netplay.title") },
          { tag: "span", className: "netplay-status", text: state.status },
        ],
      },
      {
        tag: "div",
        className: "netplay-frame",
        text:
          `frame ${state.frame} · sent ${state.framesSent}` +
          (state.inputLeadFrames === undefined
            ? ""
            : ` · input delay ${state.inputLeadFrames}f (${Math.round(
                state.inputLeadFrames * GAME_FRAME_MS,
              )}ms)`),
      },
      ...perfRows,
      {
        tag: "ul",
        className: "netplay-peers",
        children:
          state.peers.length > 0
            ? state.peers.map(peerRow)
            : [{ tag: "li", className: "netplay-empty", text: t("netplay.noPeers") }],
      },
    ],
  };
}
