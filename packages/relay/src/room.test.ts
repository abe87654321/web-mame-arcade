import { describe, expect, it } from "vitest";
import { PLAYER_SLOTS } from "@wma/protocol";
import { RelayError, RoomManager } from "./room";
import { TokenError, type TokenClaims, type TokenVerifier } from "./token";

/** Token format for tests: `<sub>` or `<sub>@<name>`; `bad` always fails. */
const fakeVerifier: TokenVerifier = {
  verify(token: string): TokenClaims {
    if (token === "bad") throw new TokenError("nope");
    const [sub, name] = token.split("@");
    if (!sub) throw new TokenError("nope");
    return name ? { sub, name, exp: 9_999_999_999 } : { sub, exp: 9_999_999_999 };
  },
};

function manager() {
  return new RoomManager(fakeVerifier);
}

describe("RoomManager.join", () => {
  it("seats players in the lowest free slot", () => {
    const rooms = manager();
    expect(rooms.join("c1", { room: "r", role: "player", token: "alice" }).slot).toBe(0);
    expect(rooms.join("c2", { room: "r", role: "player", token: "bob" }).slot).toBe(1);
    expect(rooms.join("c3", { room: "r", role: "player", token: "carol" }).slot).toBe(2);
  });

  it("rejects the player that would exceed the slots", () => {
    const rooms = manager();
    for (let i = 0; i < PLAYER_SLOTS; i++) {
      rooms.join(`c${i}`, { room: "r", role: "player", token: `u${i}` });
    }
    try {
      rooms.join("overflow", { room: "r", role: "player", token: "late" });
      throw new Error("expected a throw");
    } catch (error) {
      expect(error).toBeInstanceOf(RelayError);
      expect((error as RelayError).code).toBe("room_full");
    }
  });

  it("lets viewers in beyond the player slots with no slot", () => {
    const rooms = manager();
    for (let i = 0; i < PLAYER_SLOTS; i++) {
      rooms.join(`c${i}`, { room: "r", role: "player", token: `u${i}` });
    }
    const viewer = rooms.join("c9", { room: "r", role: "viewer", token: "watcher" });
    expect(viewer.slot).toBeNull();
    expect(viewer.role).toBe("viewer");
  });

  it("propagates a token failure without seating anyone", () => {
    const rooms = manager();
    expect(() => rooms.join("c1", { room: "r", role: "player", token: "bad" })).toThrow(
      TokenError,
    );
    expect(rooms.roomIdOf("c1")).toBeUndefined();
  });

  it("reuses the slot when the same user reconnects", () => {
    const rooms = manager();
    rooms.join("c1", { room: "r", role: "player", token: "alice" });
    const rejoin = rooms.join("c2", { room: "r", role: "player", token: "alice" });
    expect(rejoin.slot).toBe(0);
    expect(rooms.roomIdOf("c1")).toBeUndefined();
    expect(rooms.broadcastTargets("r")).toEqual(["c2"]);
  });

  it("rejects joining a second room on the same connection", () => {
    const rooms = manager();
    rooms.join("c1", { room: "a", role: "player", token: "alice" });
    try {
      rooms.join("c1", { room: "b", role: "player", token: "alice" });
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as RelayError).code).toBe("already_joined");
    }
    expect(rooms.roomIdOf("c1")).toBe("a");
    expect(rooms.broadcastTargets("b")).toEqual([]);
  });

  it("re-seats a viewer as a player when the role changes", () => {
    const rooms = manager();
    rooms.join("c1", { room: "r", role: "viewer", token: "alice" });
    const rejoin = rooms.join("c2", { room: "r", role: "player", token: "alice" });
    expect(rejoin).toMatchObject({ role: "player", slot: 0 });
    expect(rooms.snapshot("c2").players).toEqual([{ slot: 0, name: "player", ready: false }]);
  });

  it("keeps the exact slot when a user reconnects through a hole", () => {
    const rooms = manager();
    rooms.join("c0", { room: "r", role: "player", token: "u0" });
    rooms.join("c1", { room: "r", role: "player", token: "u1" });
    rooms.join("c2", { room: "r", role: "player", token: "u2" });
    rooms.leave("c1");
    const rejoin = rooms.join("c2b", { room: "r", role: "player", token: "u2" });
    expect(rejoin.slot).toBe(2);
  });

  it("keeps membership when a role switch is rejected as room_full", () => {
    const rooms = manager();
    for (let i = 0; i < PLAYER_SLOTS; i++) {
      rooms.join(`p${i}`, { room: "r", role: "player", token: `u${i}` });
    }
    rooms.join("v1", { room: "r", role: "viewer", token: "watcher" });
    try {
      rooms.join("v2", { room: "r", role: "player", token: "watcher" });
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as RelayError).code).toBe("room_full");
    }
    expect(rooms.roomIdOf("v1")).toBe("r");
    expect(rooms.broadcastTargets("r")).toHaveLength(PLAYER_SLOTS + 1);
  });

  it("applies a role change on the same connection", () => {
    const rooms = manager();
    rooms.join("c1", { room: "r", role: "viewer", token: "alice" });
    const changed = rooms.join("c1", { room: "r", role: "player", token: "alice" });
    expect(changed).toMatchObject({ role: "player", slot: 0 });
  });
});

describe("RoomManager.leave", () => {
  it("frees the slot for the next player", () => {
    const rooms = manager();
    rooms.join("c1", { room: "r", role: "player", token: "alice" });
    rooms.join("c2", { room: "r", role: "player", token: "bob" });
    rooms.leave("c1");
    const next = rooms.join("c3", { room: "r", role: "player", token: "carol" });
    expect(next.slot).toBe(0);
  });

  it("drops an emptied room", () => {
    const rooms = manager();
    rooms.join("c1", { room: "r", role: "viewer", token: "alice" });
    rooms.leave("c1");
    expect(rooms.roomIdOf("c1")).toBeUndefined();
    expect(rooms.broadcastTargets("r")).toEqual([]);
  });
});

describe("RoomManager.signal", () => {
  function seated() {
    const rooms = manager();
    rooms.join("c1", { room: "r", role: "player", token: "alice" });
    rooms.join("c2", { room: "r", role: "player", token: "bob" });
    rooms.join("c9", { room: "r", role: "viewer", token: "watcher" });
    return rooms;
  }

  it("routes to the connection seated in the target slot with the sender slot", () => {
    expect(seated().signal("c1", { t: "rtc.signal", to: 1 })).toEqual({
      target: "c2",
      from: 0,
    });
  });

  it("rejects an unoccupied slot", () => {
    try {
      seated().signal("c1", { t: "rtc.signal", to: 3 });
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as RelayError).code).toBe("unknown_peer");
    }
  });

  it("rejects a sender that never joined", () => {
    try {
      seated().signal("ghost", { t: "rtc.signal", to: 0 });
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as RelayError).code).toBe("not_joined");
    }
  });

  it("rejects a slot-less viewer as a signal sender", () => {
    try {
      seated().signal("c9", { t: "rtc.signal", to: 0 });
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as RelayError).code).toBe("not_joined");
    }
  });

  it("connects a stream's viewers with its host only (T61)", () => {
    const rooms = manager();
    const room = "r~stream";
    rooms.join("host", { room, role: "player", token: "alice" });
    rooms.join("guest", { room, role: "player", token: "bob" });
    rooms.join("v1", { room, role: "viewer", token: "carol" });
    rooms.join("v2", { room, role: "viewer", token: "dave" });
    const first = rooms.signal("v1", { t: "rtc.signal", to: 0 });
    const second = rooms.signal("v2", { t: "rtc.signal", to: 0 });
    expect(first).toEqual({ target: "host", from: PLAYER_SLOTS });
    expect(second).toEqual({ target: "host", from: PLAYER_SLOTS + 1 });
    expect(rooms.signal("host", { t: "rtc.signal", to: second.from })).toEqual({
      target: "v2",
      from: 0,
    });
    expect(() => rooms.signal("v1", { t: "rtc.signal", to: 1 })).toThrow(RelayError);
    // A number is never used twice: a late signal cannot reach somebody else.
    rooms.leave("v2");
    rooms.join("v3", { room, role: "viewer", token: "dave" });
    expect(() => rooms.signal("host", { t: "rtc.signal", to: second.from })).toThrow(RelayError);
    expect(rooms.signal("v3", { t: "rtc.signal", to: 0 }).from).toBe(PLAYER_SLOTS + 2);
  });

  it("keeps rooms isolated", () => {
    const rooms = seated();
    rooms.join("x1", { room: "other", role: "player", token: "dave" });
    expect(() => rooms.signal("c1", { t: "rtc.signal", to: 0 })).not.toThrow();
    expect(rooms.signal("c1", { t: "rtc.signal", to: 1 })).toEqual({
      target: "c2",
      from: 0,
    });
  });
});

describe("RoomManager.begin", () => {
  function twoPlayers() {
    const rooms = manager();
    rooms.join("c1", { room: "r", role: "player", token: "alice" });
    rooms.join("c2", { room: "r", role: "player", token: "bob" });
    return rooms;
  }

  it("records the host's start and flips the room to playing", () => {
    const rooms = twoPlayers();
    const result = rooms.begin("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });
    expect(result).toEqual({ roomId: "r", from: 0 });
    expect(rooms.snapshot("c2").status).toBe("playing");
  });

  it("lets the lowest occupied slot start even when it is not slot 0", () => {
    const rooms = manager();
    rooms.join("c1", { room: "r", role: "viewer", token: "watcher" });
    rooms.join("c2", { room: "r", role: "player", token: "bob" });
    expect(rooms.begin("c2", { t: "game.start", startFrame: 0, inputDelay: 2 }).from).toBe(0);
  });

  it("rejects a non-host player", () => {
    const rooms = twoPlayers();
    try {
      rooms.begin("c2", { t: "game.start", startFrame: 0, inputDelay: 2 });
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as RelayError).code).toBe("not_host");
    }
  });

  it("rejects a slot-less viewer", () => {
    const rooms = twoPlayers();
    rooms.join("c9", { room: "r", role: "viewer", token: "watcher" });
    try {
      rooms.begin("c9", { t: "game.start", startFrame: 0, inputDelay: 2 });
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as RelayError).code).toBe("not_joined");
    }
  });

  it("rejects an unjoined connection", () => {
    try {
      twoPlayers().begin("ghost", { t: "game.start", startFrame: 0, inputDelay: 2 });
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as RelayError).code).toBe("not_joined");
    }
  });

  it("rejects a second start", () => {
    const rooms = twoPlayers();
    rooms.begin("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });
    try {
      rooms.begin("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as RelayError).code).toBe("already_started");
    }
  });
});

describe("RoomManager.setReady", () => {
  function seated() {
    const rooms = manager();
    rooms.join("c1", { room: "r", role: "player", token: "alice" });
    rooms.join("c2", { room: "r", role: "player", token: "bob" });
    return rooms;
  }

  it("records a player's ready flag in the room snapshot", () => {
    const rooms = seated();
    expect(rooms.setReady("c1", { t: "player.ready", ready: true })).toEqual({
      roomId: "r",
      from: 0,
    });
    expect(rooms.snapshot("c2").players).toEqual([
      { slot: 0, name: "player", ready: true },
      { slot: 1, name: "player", ready: false },
    ]);
  });

  it("ignores a client-supplied player slot (relay-authoritative)", () => {
    const rooms = seated();
    rooms.setReady("c1", { t: "player.ready", ready: true, player: 1 });
    expect(rooms.snapshot("c1").players[0]).toEqual({
      slot: 0,
      name: "player",
      ready: true,
    });
  });

  it("allows toggling back to not ready", () => {
    const rooms = seated();
    rooms.setReady("c1", { t: "player.ready", ready: true });
    rooms.setReady("c1", { t: "player.ready", ready: false });
    expect(rooms.snapshot("c1").players[0]?.ready).toBe(false);
  });

  it("rejects a slot-less viewer", () => {
    const rooms = seated();
    rooms.join("c9", { room: "r", role: "viewer", token: "watcher" });
    try {
      rooms.setReady("c9", { t: "player.ready", ready: true });
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as RelayError).code).toBe("not_joined");
    }
  });

  it("rejects an unjoined connection", () => {
    try {
      seated().setReady("ghost", { t: "player.ready", ready: true });
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as RelayError).code).toBe("not_joined");
    }
  });
});

describe("RoomManager.setPause", () => {
  function playing() {
    const rooms = manager();
    rooms.join("c1", { room: "r", role: "player", token: "alice" });
    rooms.join("c2", { room: "r", role: "player", token: "bob" });
    rooms.begin("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });
    return rooms;
  }

  it("aggregates pause across the room's seated players", () => {
    const rooms = playing();
    // One player pausing pauses the whole room.
    expect(rooms.setPause("c1", { t: "player.pause", paused: true })).toEqual({
      roomId: "r",
      from: 0,
      paused: true,
    });
    // A second pause does not change the aggregate.
    expect(rooms.setPause("c2", { t: "player.pause", paused: true }).paused).toBe(true);
    // One resume leaves the room paused while the other is still paused.
    expect(rooms.setPause("c1", { t: "player.pause", paused: false }).paused).toBe(true);
    // The room unpauses only when the last paused player resumes.
    expect(rooms.setPause("c2", { t: "player.pause", paused: false }).paused).toBe(false);
  });

  it("drops a disconnected player from the paused set", () => {
    const rooms = playing();
    rooms.setPause("c1", { t: "player.pause", paused: true });
    rooms.leave("c1");
    // The room must not stay paused because a hidden tab's socket vanished.
    expect(rooms.setPause("c2", { t: "player.pause", paused: true }).paused).toBe(true);
    expect(rooms.setPause("c2", { t: "player.pause", paused: false }).paused).toBe(false);
  });

  it("clears the paused set when a new match starts", () => {
    const rooms = playing();
    rooms.setPause("c1", { t: "player.pause", paused: true });
    rooms.end("c1", { t: "game.end", frame: 10 });
    rooms.begin("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });
    // c2's resume reads false only if c1's pause from the previous match was cleared.
    expect(rooms.setPause("c2", { t: "player.pause", paused: true }).paused).toBe(true);
    expect(rooms.setPause("c2", { t: "player.pause", paused: false }).paused).toBe(false);
  });

  it("requires a playing room and a seated player", () => {
    const rooms = manager();
    rooms.join("c1", { room: "r", role: "player", token: "alice" });
    rooms.join("c9", { room: "r", role: "viewer", token: "watcher" });
    try {
      rooms.setPause("c1", { t: "player.pause", paused: true });
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as RelayError).code).toBe("not_playing");
    }
    rooms.begin("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });
    try {
      rooms.setPause("c9", { t: "player.pause", paused: true });
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as RelayError).code).toBe("not_joined");
    }
    try {
      rooms.setPause("ghost", { t: "player.pause", paused: true });
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as RelayError).code).toBe("not_joined");
    }
  });
});

describe("RoomManager.recordHash", () => {
  function playing() {
    const rooms = manager();
    rooms.join("c1", { room: "r", role: "player", token: "alice" });
    rooms.join("c2", { room: "r", role: "player", token: "bob" });
    rooms.begin("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });
    return rooms;
  }

  it("reports no mismatch for two slots agreeing on a frame", () => {
    const rooms = playing();
    expect(rooms.recordHash("c1", { t: "hash", frame: 60, crc32: 0xabcd })).toEqual({
      roomId: "r",
      slot: 0,
      frame: 60,
      mismatch: false,
    });
    expect(rooms.recordHash("c2", { t: "hash", frame: 60, crc32: 0xabcd }).mismatch).toBe(
      false,
    );
  });

  it("reports a mismatch when two slots disagree on a frame", () => {
    const rooms = playing();
    rooms.recordHash("c1", { t: "hash", frame: 60, crc32: 0xabcd });
    expect(rooms.recordHash("c2", { t: "hash", frame: 60, crc32: 0x1234 }).mismatch).toBe(
      true,
    );
  });

  it("ignores a repeated hash for the same slot and frame (first wins)", () => {
    const rooms = playing();
    rooms.recordHash("c1", { t: "hash", frame: 60, crc32: 0xabcd });
    expect(rooms.recordHash("c1", { t: "hash", frame: 60, crc32: 0x9999 }).mismatch).toBe(
      false,
    );
    // The first value is authoritative, so c2 agreeing with it is no mismatch.
    expect(rooms.recordHash("c2", { t: "hash", frame: 60, crc32: 0xabcd }).mismatch).toBe(
      false,
    );
  });

  it("compares only the latest frame", () => {
    const rooms = playing();
    rooms.recordHash("c1", { t: "hash", frame: 60, crc32: 0xabcd });
    rooms.recordHash("c2", { t: "hash", frame: 60, crc32: 0x1234 });
    // Both move on to frame 120 with the same value: fresh comparison, no mismatch.
    rooms.recordHash("c1", { t: "hash", frame: 120, crc32: 0xaa });
    expect(rooms.recordHash("c2", { t: "hash", frame: 120, crc32: 0xaa }).mismatch).toBe(
      false,
    );
    // Stale frame 60 is ignored.
    expect(rooms.recordHash("c2", { t: "hash", frame: 60, crc32: 0x1234 }).mismatch).toBe(
      false,
    );
  });

  it("ignores an absurd frame jump that would strand the comparison", () => {
    const rooms = playing();
    // The very first hash is absurd: it must not move the comparison frame and
    // disable detection for the rest of the match.
    expect(
      rooms.recordHash("c1", { t: "hash", frame: 0xffffffff, crc32: 0 }).mismatch,
    ).toBe(false);
    // The genuine frame 60 comparison still works.
    rooms.recordHash("c1", { t: "hash", frame: 60, crc32: 0xabcd });
    expect(rooms.recordHash("c2", { t: "hash", frame: 60, crc32: 0x1234 }).mismatch).toBe(
      true,
    );
  });

  it("rejects a slot-less viewer", () => {
    const rooms = playing();
    rooms.join("c9", { room: "r", role: "viewer", token: "watcher" });
    try {
      rooms.recordHash("c9", { t: "hash", frame: 60, crc32: 0 });
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as RelayError).code).toBe("not_joined");
    }
  });

  it("rejects an unjoined connection", () => {
    try {
      playing().recordHash("ghost", { t: "hash", frame: 60, crc32: 0 });
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as RelayError).code).toBe("not_joined");
    }
  });

  it("rejects a hash before the game starts", () => {
    const rooms = manager();
    rooms.join("c1", { room: "r", role: "player", token: "alice" });
    try {
      rooms.recordHash("c1", { t: "hash", frame: 60, crc32: 0 });
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as RelayError).code).toBe("not_playing");
    }
  });
});

describe("RoomManager.snapshotForResync", () => {
  function playing() {
    const rooms = manager();
    rooms.join("c1", { room: "r", role: "player", token: "alice" });
    rooms.join("c2", { room: "r", role: "player", token: "bob" });
    rooms.begin("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });
    return rooms;
  }

  it("accepts the host's snapshot", () => {
    expect(playing().snapshotForResync("c1")).toEqual({ roomId: "r", from: 0 });
  });

  it("rejects a non-host player", () => {
    try {
      playing().snapshotForResync("c2");
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as RelayError).code).toBe("not_host");
    }
  });

  it("rejects a slot-less viewer", () => {
    const rooms = playing();
    rooms.join("c9", { room: "r", role: "viewer", token: "watcher" });
    try {
      rooms.snapshotForResync("c9");
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as RelayError).code).toBe("not_joined");
    }
  });

  it("rejects a snapshot before the game starts", () => {
    const rooms = manager();
    rooms.join("c1", { room: "r", role: "player", token: "alice" });
    try {
      rooms.snapshotForResync("c1");
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as RelayError).code).toBe("not_playing");
    }
  });
});

describe("RoomManager.snapshot", () => {
  it("describes a pre-game room with nullable game fields", () => {
    const rooms = manager();
    rooms.join("c2", { room: "r", role: "player", token: "bob@Bob" });
    rooms.join("c1", { room: "r", role: "player", token: "alice@Alice" });
    expect(rooms.snapshot("c1")).toEqual({
      t: "room.state",
      room: "r",
      self: 1,
      players: [
        { slot: 0, name: "Bob", ready: false },
        { slot: 1, name: "Alice", ready: false },
      ],
      game: null,
      coreHash: null,
      romHash: null,
      dips: {},
      status: "waiting",
    });
  });

  it("reports a null self slot for a viewer", () => {
    const rooms = manager();
    rooms.join("c1", { room: "r", role: "player", token: "alice" });
    rooms.join("c9", { room: "r", role: "viewer", token: "watcher" });
    expect(rooms.snapshot("c9").self).toBeNull();
    expect(rooms.snapshot("c1").self).toBe(0);
  });
});

describe("RoomManager A/V (T41)", () => {
  function playing() {
    const rooms = manager();
    rooms.join("c1", { room: "r", role: "player", token: "alice@Alice" });
    rooms.join("c2", { room: "r", role: "player", token: "bob@Bob" });
    rooms.join("v1", { room: "r", role: "viewer", token: "watcher" });
    rooms.setGame("c1", {
      t: "game.set",
      driver: "gridlee",
      coreHash: "a".repeat(64),
      mameCommit: "b".repeat(40),
      romHash: "c".repeat(64),
      dips: {},
    });
    rooms.begin("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });
    return rooms;
  }

  it("lets only the host toggle A/V in a playing room", () => {
    const rooms = playing();
    expect(rooms.setVideo("c1", true)).toEqual({ roomId: "r", from: 0 });
    expect(rooms.videoEnabled("r")).toBe(true);
    expect(rooms.setVideo("c1", false)).toEqual({ roomId: "r", from: 0 });
    expect(rooms.videoEnabled("r")).toBe(false);

    try {
      rooms.setVideo("c2", true);
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as RelayError).code).toBe("not_host");
    }
    try {
      rooms.setVideo("v1", true);
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as RelayError).code).toBe("not_joined");
    }
  });

  it("rejects A/V before the match starts", () => {
    const rooms = manager();
    rooms.join("c1", { room: "r", role: "player", token: "alice" });
    try {
      rooms.setVideo("c1", true);
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as RelayError).code).toBe("not_playing");
    }
  });

  it("flags video in the viewer handshake and clears it per match", () => {
    const rooms = playing();
    rooms.setVideo("c1", true);
    expect(rooms.viewerState("v1")?.video).toBe(true);
    // A new match starts with A/V off.
    rooms.end("c1", { t: "game.end", frame: 10 });
    rooms.begin("c1", { t: "game.start", startFrame: 20, inputDelay: 2 });
    expect(rooms.videoEnabled("r")).toBe(false);
    expect(rooms.viewerState("v1")?.video).toBe(false);
  });

  it("grants the host publish and every other member subscribe-only", () => {
    const rooms = playing();
    expect(rooms.livekitGrants("r")).toEqual([
      { connectionId: "c1", identity: "alice", name: "Alice", canPublish: true },
      { connectionId: "c2", identity: "bob", name: "Bob", canPublish: false },
      { connectionId: "v1", identity: "watcher", name: "player", canPublish: false },
    ]);
    expect(rooms.livekitGrant("v1")).toEqual({
      connectionId: "v1",
      identity: "watcher",
      name: "player",
      canPublish: false,
    });
    expect(rooms.livekitGrant("ghost")).toBeNull();
  });
});

describe("RoomManager.recordScore (T32)", () => {
  function playing() {
    const rooms = manager();
    rooms.join("c1", { room: "r", role: "player", token: "alice@Alice" });
    rooms.join("c2", { room: "r", role: "player", token: "bob@Bob" });
    rooms.join("v1", { room: "r", role: "viewer", token: "watcher" });
    rooms.setGame("c1", {
      t: "game.set",
      driver: "gridlee",
      coreHash: "a".repeat(64),
      mameCommit: "b".repeat(40),
      romHash: "c".repeat(64),
      dips: {},
    });
    rooms.begin("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });
    return rooms;
  }

  function code(fn: () => void): string {
    try {
      fn();
      throw new Error("expected a throw");
    } catch (error) {
      expect(error).toBeInstanceOf(RelayError);
      return (error as RelayError).code;
    }
  }

  it("stamps the sender slot and ignores a forged client player", () => {
    const rooms = playing();
    expect(
      rooms.recordScore("c2", { t: "score.live", player: 0, score: 42, frame: 90 }),
    ).toEqual({ roomId: "r", from: 1, score: 42 });
  });

  it("keeps the latest score per slot (last write wins)", () => {
    const rooms = playing();
    rooms.recordScore("c1", { t: "score.live", score: 10, frame: 60 });
    rooms.recordScore("c1", { t: "score.live", score: 20, frame: 120 });
    rooms.end("c1", { t: "game.end", frame: 120 });
    const { log } = rooms.takeFinished().at(-1)!;
    expect(log.end.scores).toEqual([
      { slot: 0, score: 20 },
      { slot: 1, score: 0 },
    ]);
  });

  it("writes per-slot end.scores in slot order with 0 defaults", () => {
    const rooms = playing();
    rooms.recordScore("c2", { t: "score.live", score: 7, frame: 90 });
    rooms.end("c1", { t: "game.end", frame: 90 });
    const { log } = rooms.takeFinished().at(-1)!;
    expect(log.end.scores).toEqual([
      { slot: 0, score: 0 },
      { slot: 1, score: 7 },
    ]);
  });

  it("clears recorded scores on a new match", () => {
    const rooms = playing();
    rooms.recordScore("c1", { t: "score.live", score: 99, frame: 90 });
    rooms.end("c1", { t: "game.end", frame: 90 });
    rooms.begin("c1", { t: "game.start", startFrame: 90, inputDelay: 2 });
    rooms.end("c1", { t: "game.end", frame: 91 });
    const { log } = rooms.takeFinished().at(-1)!;
    expect(log.end.scores).toEqual([
      { slot: 0, score: 0 },
      { slot: 1, score: 0 },
    ]);
  });

  it("rejects a viewer, an unseated connection and a pre-start room", () => {
    const rooms = playing();
    expect(
      code(() => rooms.recordScore("v1", { t: "score.live", score: 1, frame: 0 })),
    ).toBe("not_joined");
    expect(
      code(() => rooms.recordScore("ghost", { t: "score.live", score: 1, frame: 0 })),
    ).toBe("not_joined");

    const fresh = manager();
    fresh.join("c9", { room: "r", role: "player", token: "x" });
    expect(
      code(() => fresh.recordScore("c9", { t: "score.live", score: 1, frame: 0 })),
    ).toBe("not_playing");
  });
});
