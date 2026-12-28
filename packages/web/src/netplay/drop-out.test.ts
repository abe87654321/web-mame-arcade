import { gunzipSync } from "node:zlib";
import { decodeInputLog } from "@wma/protocol";
import { describe, expect, it } from "vitest";
import { createRoomSim, firstDifference, nextState, type SimGame } from "./room-sim";

/** Frames a player must gain in 10 s to have kept playing at full speed. */
const TEN_SECONDS = 580;

/** Replay the relay's stored log like the verifier does, and compare. */
function expectLogReplays(bytes: Uint8Array, player: SimGame, from = 0): void {
  const log = decodeInputLog(new Uint8Array(gunzipSync(bytes)));
  const slots = log.start.players.map((p) => p.slot);
  let state = 1;
  log.frames.forEach((row, frame) => {
    const inputs = [0, 0, 0, 0];
    slots.forEach((slot, i) => (inputs[slot] = row[i]!));
    state = nextState(state, inputs);
    if (frame >= from) expect(state, `frame ${frame}`).toBe(player.states.get(frame));
  });
  expect(log.frames.length).toBeGreaterThan(TEN_SECONDS);
}

describe.each([
  ["lockstep", false],
  ["rollback", true],
])("dropping out of a %s match (T57)", (_name, rollback) => {
  it.each([
    ["the guest leaves", 1, "leave"],
    ["the guest's tab closes", 1, "vanish"],
    ["the host leaves", 0, "leave"],
    ["the host's tab closes", 0, "vanish"],
  ] as const)("the other player plays on when %s", async (_what, slot, how) => {
    const sim = createRoomSim({ rollback });
    const players = await sim.start("alice", "bob");
    const [goes, stays] = [players[slot]!, players[1 - slot]!];
    const before = stays.match.frame();
    goes[how]();
    await sim.run(10_000);

    expect(stays.match.frame() - before).toBeGreaterThan(TEN_SECONDS);
    expect(stays.status).toBe("running");
    expect(stays.lobby).toMatchObject({ roomStatus: "playing", isHost: true });
    expect(stays.lobby.players.map((p) => p.slot)).toEqual([1 - slot]);
    // The missing player holds no buttons, whatever it held when it left.
    expect(stays.inputs.get(stays.match.frame() - 1)![slot]).toBe(0);
    expect(sim.logs).toHaveLength(0);

    // The last one out closes the match, and the verifier can replay it.
    stays.leave();
    await sim.run(500);
    expect(sim.logs).toHaveLength(1);
    expect(sim.logs[0]!.players).toHaveLength(2);
    expectLogReplays(sim.logs[0]!.bytes, stays);
  });

  it("does not stay paused when a hidden player closes the tab", async () => {
    const sim = createRoomSim({ rollback });
    const [alice, bob] = await sim.start("alice", "bob");
    bob!.match.setPaused(true);
    await sim.run(500);
    expect(alice!.status).toBe("paused");
    const before = alice!.match.frame();
    bob!.vanish();
    await sim.run(10_000);
    expect(alice!.match.frame() - before).toBeGreaterThan(TEN_SECONDS);
  });

  it("keeps the remaining players in the same game", async () => {
    const sim = createRoomSim({ rollback });
    const [alice, bob, carol] = await sim.start("alice", "bob", "carol");
    alice!.vanish();
    await sim.run(5000);
    const frame = bob!.match.frame();
    expect(firstDifference(bob!, carol!)).toBeNull();
    bob!.leave();
    await sim.run(10_000);
    expect(carol!.match.frame() - frame).toBeGreaterThan(TEN_SECONDS);
    expect(sim.relayEvents).not.toContain("desync");
  });

  it("keeps a viewer watching, also one that joins later", async () => {
    const sim = createRoomSim({ rollback });
    const [alice, bob] = await sim.start("alice", "bob");
    const early = sim.watch("early");
    await sim.run(4000);
    bob!.leave();
    await sim.run(500);
    const late = sim.watch("late");
    await sim.run(10_000);
    for (const watching of [early, late]) {
      expect(alice!.match.frame() - watching.viewer.frame()).toBeLessThan(400);
      expect(watching.states.size).toBeGreaterThan(100);
      expect(firstDifference(alice!, watching)).toBeNull();
    }
  });

  it("uploads a state only when somebody starts to watch (T74)", async () => {
    const sim = createRoomSim({ rollback });
    const [alice, bob] = await sim.start("alice", "bob");
    const uploads = () =>
      [...alice!.events, ...bob!.events].filter((event) => event === "viewer-snapshot").length;
    await sim.run(30_000);
    expect(uploads()).toBe(0);
    const watching = [sim.watch("carol"), sim.watch("dave")];
    await sim.run(1000);
    expect(uploads()).toBe(1);
    await sim.run(30_000);
    expect(uploads()).toBe(1);
    for (const { viewer } of watching) {
      expect(alice!.match.frame() - viewer.frame()).toBeLessThanOrEqual(12);
    }
    // The host disappears just as somebody joins: the next host answers.
    const late = sim.watch("erin");
    alice!.vanish();
    await sim.run(3000);
    expect(uploads()).toBe(2);
    for (const watcher of [...watching, late]) {
      expect(bob!.match.frame() - watcher.viewer.frame()).toBeLessThanOrEqual(12);
      expect(firstDifference(bob!, watcher)).toBeNull();
    }
  });

  it("shows a viewer the game a fraction of a second behind the players (T65)", async () => {
    const sim = createRoomSim({ rollback });
    const [alice, bob] = await sim.start("alice", "bob");
    const watching = sim.watch("carol");
    await sim.run(8000);
    for (let i = 0; i < 20; i++) {
      await sim.run(100);
      expect(alice!.match.frame() - watching.viewer.frame()).toBeLessThanOrEqual(12);
    }
    // The match ends: the viewer still sees all of it.
    alice!.leave();
    await sim.run(1000);
    bob!.leave();
    await sim.run(1000);
    expect(bob!.match.frame() - watching.viewer.frame()).toBeLessThanOrEqual(3);
    expectLogReplays(sim.logs[0]!.bytes, watching, Math.min(...watching.states.keys()));
  });

  it("does not seat a page that opens the running match", async () => {
    const sim = createRoomSim({ rollback });
    const [alice, bob] = await sim.start("alice", "bob");
    alice!.vanish();
    await sim.run(1000);
    const again = sim.join("alice");
    const before = bob!.match.frame();
    await sim.run(10_000);
    expect(again.status).toBe("match-started");
    expect(bob!.match.isHost()).toBe(true);
    expect(bob!.match.frame() - before).toBeGreaterThan(TEN_SECONDS);
  });
});

describe.each([
  ["lockstep", false],
  ["rollback", true],
])("recovering a %s match (T57)", (_name, rollback) => {
  it.each([0, 1])("stays in step after player %i hangs for 3 s", async (slot) => {
    const sim = createRoomSim({ rollback });
    const [alice, bob] = await sim.start("alice", "bob");
    [alice, bob][slot]!.hungUntil = sim.now() + 3000;
    await sim.run(15_000);
    expect(firstDifference(alice!, bob!)).toBeNull();
    expect(sim.relayEvents).not.toContain("desync");
    expect(alice!.match.frame()).toBeGreaterThan(850);
  });

  it("needs one snapshot to repair a real desync", async () => {
    const sim = createRoomSim({ rollback });
    const [alice, bob] = await sim.start("alice", "bob");
    // Bob's machine goes wrong on its own.
    bob!.core.load(new Uint8Array([1, 2, 3, 4]), bob!.match.frame() - 1);
    await sim.run(10_000);
    expect(sim.relayEvents.filter((event) => event === "desync")).toHaveLength(1);
    const recent = alice!.match.frame() - 400;
    expect(firstDifference(alice!, bob!, recent)).toBeNull();
    alice!.leave();
    await sim.run(1000);
    bob!.leave();
    await sim.run(500);
    expectLogReplays(sim.logs[0]!.bytes, bob!, recent);
  });
});
