import { describe, expect, it } from "vitest";
import type { PerfSnapshot } from "../netplay/perf";
import type { ViewNode } from "../ui/view";
import { buildNetplayOverlay, type NetplayOverlayState } from "./netplay-overlay";
import { translate } from "../i18n";

const t = translate("en");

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

function perf(overrides: Partial<PerfSnapshot> = {}): PerfSnapshot {
  return {
    samples: 60,
    raf: { arrivals: 61, fps: 60, longestGapMs: 34, gapsOver50: 0 },
    tick: { meanMs: 14, p95Ms: 18, maxMs: 30 },
    activeSamples: 50,
    activeTick: { meanMs: 16, p95Ms: 20, maxMs: 30 },
    activeParts: { step: 9, save: 2, hash: 0, send: 1, load: 0, render: 0 },
    activeOutsideCoreMs: 7,
    activeOutsideCorePct: 43.8,
    parts: { step: 6, save: 2, hash: 0, send: 1, load: 0, render: 0 },
    residualMs: 5,
    outsideCoreMs: 8,
    outsideCorePct: 57.1,
    ...overrides,
  };
}

function state(overrides: Partial<NetplayOverlayState> = {}): NetplayOverlayState {
  return {
    frame: 120,
    status: "playing online",
    framesSent: 122,
    perf: perf(),
    peers: [
      {
        slot: 1,
        rttMs: 42.4,
        rttInformational: true,
        jitterMs: 3.2,
        lost: 1,
        lostAfterBoth: 1,
        received: 120,
        p2p: 118,
        relay: 2,
        p2pGaps: 3,
        relayGaps: 1,
        duplicates: 4,
        p2pInfo: { received: 118, gaps: 3, highestFirst: 120 },
        relayInfo: { received: 2, gaps: 1, highestFirst: 120 },
      },
    ],
    ...overrides,
  };
}

describe("buildNetplayOverlay", () => {
  it("shows the frame, status and sent count", () => {
    const tree = buildNetplayOverlay(state(), t);
    expect(find(tree, "netplay-status")?.text).toBe("playing online");
    expect(find(tree, "netplay-frame")?.text).toBe("frame 120 · sent 122");
  });

  it("shows the felt input delay when the match reports it (T55)", () => {
    const tree = buildNetplayOverlay(state({ inputLeadFrames: 3 }), t);
    expect(find(tree, "netplay-frame")?.text).toBe(
      "frame 120 · sent 122 · input delay 3f (50ms)",
    );
  });

  it("renders one row per peer with rtt, jitter, loss and source counts", () => {
    const tree = buildNetplayOverlay(state(), t);
    const rows = findAll(tree, "netplay-peer");
    expect(rows).toHaveLength(1);
    expect(find(rows[0]!, "netplay-peer__rtt")?.text).toBe("rtt(ack) 42ms");
    expect(find(rows[0]!, "netplay-peer__jitter")?.text).toBe("jit 3ms");
    expect(find(rows[0]!, "netplay-peer__loss")?.text).toBe("lost 1/120");
    expect(find(rows[0]!, "netplay-peer__src")?.text).toBe(
      "p2p 118 (g3) · relay 2 (g1)",
    );
    expect(find(rows[0]!, "netplay-peer__dup")?.text).toBe("dup 4");
  });

  it("shows a dash for a peer with no samples yet", () => {
    const tree = buildNetplayOverlay(
      state({
        peers: [
          {
            slot: 1,
            rttMs: null,
            rttInformational: true,
            jitterMs: null,
            lost: 0,
            lostAfterBoth: 0,
            received: 0,
            p2p: 0,
            relay: 0,
            p2pGaps: 0,
            relayGaps: 0,
            duplicates: 0,
            p2pInfo: { received: 0, gaps: 0, highestFirst: -1 },
            relayInfo: { received: 0, gaps: 0, highestFirst: -1 },
          },
        ],
      }),
      t,
    );
    expect(find(tree, "netplay-peer__rtt")?.text).toBe("rtt(ack) —");
  });

  it("says so when there are no peers", () => {
    const tree = buildNetplayOverlay(state({ peers: [] }), t);
    expect(find(tree, "netplay-empty")?.text).toBe("no peers");
  });

  it("shows fps, the longest rAF gap and the tick split", () => {
    const tree = buildNetplayOverlay(state(), t);
    expect(find(tree, "netplay-fps")?.text).toBe("fps 60 · gap 34ms");
    expect(find(tree, "netplay-tick")?.text).toBe("tick 14ms (p95 18, max 30)");
    expect(find(tree, "netplay-outside")?.text).toBe("outside core 8ms (57%)");
  });

  it("omits the perf rows when no meter is attached", () => {
    const tree = buildNetplayOverlay(state({ perf: undefined }), t);
    expect(find(tree, "netplay-perf")).toBeUndefined();
  });
});
