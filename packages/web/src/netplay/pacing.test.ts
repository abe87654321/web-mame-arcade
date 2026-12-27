import { describe, expect, it } from "vitest";
import { selectInputDelay, selectRollbackDelay } from "./delay";
import { createLockstep } from "./lockstep";
import { simulate, type SimOptions, type SimPeerResult } from "./net-sim";
import { GAME_FRAME_MS } from "./pacer";
import { createRollback, type RollbackDeps } from "./rollback";

/**
 * T55 regression: the felt button delay must stay at the agreed D frames
 * whatever the displays, start times and hiccups. Before the fix these runs
 * settled at 70-126 ms (lockstep) and 343-4254 ms (rollback) at 20 ms RTT.
 */
const DISPLAYS: [string, SimOptions["peers"]][] = [
  ["two 60 Hz peers", [{ hz: 60 }, { hz: 60, startMs: 3 }]],
  ["a guest that boots late", [{ hz: 60 }, { hz: 60, startMs: 500 }]],
  ["a 144 Hz host and a 60 Hz guest", [{ hz: 144 }, { hz: 60, startMs: 500 }]],
  ["two 144 Hz peers", [{ hz: 144 }, { hz: 144, startMs: 500 }]],
  [
    "a guest that hangs for 400 ms",
    [{ hz: 60 }, { hz: 60, startMs: 3, hitches: [{ atMs: 3000, forMs: 400 }] }],
  ],
];

function expectSameInputs([a, b]: [SimPeerResult, SimPeerResult]): void {
  // Skip the newest frames: rollback may still correct them.
  const through = Math.min(a.frame, b.frame) - 20;
  expect(through).toBeGreaterThan(300);
  for (let frame = 0; frame < through; frame++) {
    expect(b.history.get(frame)).toBe(a.history.get(frame));
  }
}

describe.each([20, 100, 200])("pacing at %i ms RTT", (rtt) => {
  const run = (
    peers: SimOptions["peers"],
    inputDelay: number,
    create: SimOptions["create"],
  ) =>
    simulate({
      peers,
      oneWayMs: rtt / 2,
      jitterMs: 8,
      loss: 0.01,
      inputDelay,
      durationMs: 14_000,
      measureFromMs: 8000,
      bufferEarly: true,
      create,
    });
  const paced = {
    frameMs: GAME_FRAME_MS,
    peerLagFrames: () => rtt / 2 / GAME_FRAME_MS,
  };

  it.each(DISPLAYS)("lockstep holds the agreed delay with %s", (_name, peers) => {
    const delay = selectInputDelay([rtt]);
    const result = run(peers, delay, (deps) => createLockstep({ ...deps, ...paced }));
    for (const peer of result) {
      expect(peer.inputLagMs).toBeLessThan((delay + 0.5) * GAME_FRAME_MS);
      expect(peer.fps).toBeGreaterThan(59);
      expect(peer.fps).toBeLessThan(61);
      expect(peer.longestFreezeMs).toBeLessThan(60);
    }
    expectSameInputs(result);
  });

  it.each(DISPLAYS)("rollback holds the agreed delay with %s", (_name, peers) => {
    const delay = selectRollbackDelay([rtt]);
    const result = run(peers, delay, (deps) =>
      createRollback({ ...deps, ...paced } as unknown as RollbackDeps),
    );
    for (const peer of result) {
      expect(peer.inputLagMs).toBeLessThan((delay + 0.5) * GAME_FRAME_MS);
      expect(peer.fps).toBeGreaterThan(59);
      expect(peer.fps).toBeLessThan(61);
      expect(peer.longestFreezeMs).toBeLessThan(80);
    }
    expectSameInputs(result);
  });
});
