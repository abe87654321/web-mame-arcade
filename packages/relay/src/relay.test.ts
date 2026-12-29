import { describe, expect, it } from "vitest";
import { decodeInput, encodeInput } from "@wma/protocol";
import { gunzipInputLog } from "./input-log";
import { createRelay, type ClosedLog, type Outbound, type RelayOut } from "./relay";
import { TokenError, type TokenClaims, type TokenVerifier } from "./token";

const fakeVerifier: TokenVerifier = {
  verify(token: string): TokenClaims {
    if (token === "bad") throw new TokenError("nope");
    return { sub: token, exp: 9_999_999_999 };
  },
};

function relay() {
  return createRelay({ verifier: fakeVerifier });
}

function join(connectionId: string, token: string) {
  return { t: "room.join", room: "r", role: "player", token };
}

function byConnection(out: Outbound[]): Record<string, Outbound> {
  return Object.fromEntries(out.map((o) => [o.connectionId, o]));
}

describe("createRelay", () => {
  it("rejects a message that is not a known client type", () => {
    const out = relay().handle("c1", { t: "nope" });
    expect(out).toHaveLength(1);
    expect(out[0]?.message).toMatchObject({ t: "error", code: "bad_message" });
  });

  it("rejects an invalid token without seating the connection", () => {
    const r = relay();
    const out = r.handle("c1", join("c1", "bad"));
    expect(out[0]?.message).toMatchObject({ t: "error", code: "invalid_token" });
    expect(r.handle("c1", { t: "rtc.signal", to: 0 })[0]?.message).toMatchObject({
      code: "not_joined",
    });
  });

  it("answers a join with a pre-game room.state", () => {
    const out = relay().handle("c1", join("c1", "alice"));
    expect(out).toHaveLength(1);
    expect(out[0]).toEqual({
      connectionId: "c1",
      message: {
        t: "room.state",
        room: "r",
        self: 0,
        players: [{ slot: 0, name: "player", ready: false }],
        game: null,
        coreHash: null,
        romHash: null,
        dips: {},
        status: "waiting",
      },
    });
  });

  it("broadcasts the updated room.state when a second player joins", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    const out = byConnection(r.handle("c2", join("c2", "bob")));
    expect(Object.keys(out).sort()).toEqual(["c1", "c2"]);
    expect(out.c1?.message).toMatchObject({
      t: "room.state",
      self: 0,
      players: [
        { slot: 0, name: "player", ready: false },
        { slot: 1, name: "player", ready: false },
      ],
    });
    expect(out.c2?.message).toMatchObject({ t: "room.state", self: 1 });
  });

  it("routes rtc.signal only to the target slot, stamped with the sender", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    r.handle("c2", join("c2", "bob"));
    const out = r.handle("c1", { t: "rtc.signal", to: 1, sdp: { type: "offer" } });
    expect(out).toEqual([
      {
        connectionId: "c2",
        message: { t: "rtc.signal", from: 0, to: 1, sdp: { type: "offer" } },
      },
    ]);
  });

  it("overwrites a client-supplied from with the authoritative sender slot", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    r.handle("c2", join("c2", "bob"));
    const out = r.handle("c2", {
      t: "rtc.signal",
      from: 0,
      to: 0,
      sdp: { type: "answer" },
    });
    expect(out).toEqual([
      {
        connectionId: "c1",
        message: { t: "rtc.signal", from: 1, to: 0, sdp: { type: "answer" } },
      },
    ]);
  });

  it("reports an unknown target slot", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    const out = r.handle("c1", { t: "rtc.signal", to: 3 });
    expect(out[0]?.message).toMatchObject({ t: "error", code: "unknown_peer" });
  });

  it("rejects joining a second room on the same connection", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    const out = r.handle("c1", {
      t: "room.join",
      room: "other",
      role: "player",
      token: "alice",
    });
    expect(out[0]?.message).toMatchObject({ t: "error", code: "already_joined" });
  });

  it("broadcasts the host's game.start and flips status to playing", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    r.handle("c2", join("c2", "bob"));

    const out = r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });

    const starts = out.filter((o) => o.message.t === "game.start");
    expect(starts.map((o) => o.connectionId).sort()).toEqual(["c1", "c2"]);
    const states = out.filter((o) => o.message.t === "room.state");
    expect(states.map((o) => o.connectionId).sort()).toEqual(["c1", "c2"]);
    for (const state of states) {
      expect(state.message).toMatchObject({ t: "room.state", status: "playing" });
    }
  });

  it("rejects game.start from a non-host player", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    r.handle("c2", join("c2", "bob"));
    const out = r.handle("c2", { t: "game.start", startFrame: 0, inputDelay: 2 });
    expect(out[0]?.message).toMatchObject({ t: "error", code: "not_host" });
  });

  it("stamps and fans out player.ready, then re-broadcasts room.state", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    r.handle("c2", join("c2", "bob"));

    const out = r.handle("c1", { t: "player.ready", ready: true, player: 1 });

    const toggles = out.filter((o) => o.message.t === "player.ready");
    expect(toggles.map((o) => o.connectionId).sort()).toEqual(["c1", "c2"]);
    for (const toggle of toggles) {
      // The client-supplied player (1) is overwritten with the sender's slot (0).
      expect(toggle.message).toEqual({ t: "player.ready", ready: true, player: 0 });
    }
    const states = out.filter((o) => o.message.t === "room.state");
    expect(states.map((o) => o.connectionId).sort()).toEqual(["c1", "c2"]);
    expect(states[0]?.message).toMatchObject({
      t: "room.state",
      players: [
        { slot: 0, ready: true },
        { slot: 1, ready: false },
      ],
    });
  });

  it("rejects player.ready from a connection that never joined", () => {
    const out = relay().handle("c1", { t: "player.ready", ready: true });
    expect(out[0]?.message).toMatchObject({ t: "error", code: "not_joined" });
  });

  it("broadcasts a desync when two players report different hashes for a frame", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    r.handle("c2", join("c2", "bob"));
    r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });

    // The first hash has nothing to compare against: no desync.
    expect(r.handle("c1", { t: "hash", frame: 60, crc32: 0xaaaa })).toEqual([]);

    const out = byConnection(r.handle("c2", { t: "hash", frame: 60, crc32: 0xbbbb }));
    expect(Object.keys(out).sort()).toEqual(["c1", "c2"]);
    for (const entry of Object.values(out)) {
      expect(entry.message).toEqual({ t: "desync", frame: 60 });
    }
  });

  it("does not broadcast when both players agree", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    r.handle("c2", join("c2", "bob"));
    r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });

    r.handle("c1", { t: "hash", frame: 60, crc32: 0xaaaa });
    expect(r.handle("c2", { t: "hash", frame: 60, crc32: 0xaaaa })).toEqual([]);
  });

  it("rejects hash before the game starts", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    const out = r.handle("c1", { t: "hash", frame: 60, crc32: 0 });
    expect(out[0]?.message).toMatchObject({ t: "error", code: "not_playing" });
  });

  it("logs a detected desync", () => {
    const logged: { event: string; fields: Record<string, unknown> }[] = [];
    const r = createRelay({
      verifier: fakeVerifier,
      log: (event, fields) => logged.push({ event, fields }),
    });
    r.handle("c1", join("c1", "alice"));
    r.handle("c2", join("c2", "bob"));
    r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });
    r.handle("c1", { t: "hash", frame: 60, crc32: 0xaaaa });
    r.handle("c2", { t: "hash", frame: 60, crc32: 0xbbbb });

    expect(logged).toEqual([{ event: "desync", fields: { room: "r", frame: 60 } }]);
  });

  it("fans the host's state.snapshot to every other member", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    r.handle("c2", join("c2", "bob"));
    r.handle("c3", join("c3", "carol"));
    r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });

    const out = byConnection(
      r.handle("c1", {
        t: "state.snapshot",
        frame: 60,
        blobUrl: "http://relay/rooms/r/snapshot/1",
      }),
    );
    expect(Object.keys(out).sort()).toEqual(["c2", "c3"]);
    expect(out.c2?.message).toEqual({
      t: "state.snapshot",
      frame: 60,
      blobUrl: "http://relay/rooms/r/snapshot/1",
    });
  });

  it("rejects state.snapshot from a non-host", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    r.handle("c2", join("c2", "bob"));
    r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });
    const out = r.handle("c2", {
      t: "state.snapshot",
      frame: 60,
      blobUrl: "http://relay/rooms/r/snapshot/1",
    });
    expect(out[0]?.message).toMatchObject({ t: "error", code: "not_host" });
  });

  it("marks T22-unowned client types as unsupported", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    const out = r.handle("c1", { t: "chat", text: "hi" });
    expect(out[0]?.message).toMatchObject({ t: "error", code: "unsupported" });
  });

  it("broadcasts the room without a leaver on disconnect", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    r.handle("c2", join("c2", "bob"));
    const out = byConnection(r.leave("c2"));
    expect(Object.keys(out)).toEqual(["c1"]);
    expect(out.c1?.message).toMatchObject({
      t: "room.state",
      players: [{ slot: 0, name: "player", ready: false }],
    });
  });

  it("ignores leave for an unknown connection", () => {
    expect(relay().leave("ghost")).toEqual([]);
  });
});

const gameSet = {
  t: "game.set" as const,
  driver: "gridlee",
  coreHash: "a".repeat(64),
  mameCommit: "b".repeat(40),
  romHash: "c".repeat(64),
  dips: { Difficulty: "Medium" },
};

describe("createRelay (collaborative pause, T29)", () => {
  const viewerJoin = (token: string) =>
    ({ t: "room.join", room: "r", role: "viewer", token }) as const;

  function playing() {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    r.handle("c2", join("c2", "bob"));
    r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });
    return r;
  }

  it("fans the aggregate pause to every member and stamps the sender slot", () => {
    const r = playing();
    r.handle("v1", viewerJoin("watcher"));

    const first = r.handle("c1", { t: "player.pause", paused: true, player: 1 });
    expect(first.map((o) => o.connectionId).sort()).toEqual(["c1", "c2", "v1"]);
    for (const entry of first) {
      expect(entry.message).toEqual({
        t: "player.pause",
        paused: true,
        player: 0,
      });
    }

    // A second pause keeps the room paused; the first resume keeps it paused too.
    expect(r.handle("c2", { t: "player.pause", paused: true }).at(0)?.message).toEqual({
      t: "player.pause",
      paused: true,
      player: 1,
    });
    expect(r.handle("c1", { t: "player.pause", paused: false }).at(0)?.message).toEqual({
      t: "player.pause",
      paused: true,
      player: 0,
    });
    // The last resume unpauses the room.
    expect(r.handle("c2", { t: "player.pause", paused: false }).at(0)?.message).toEqual({
      t: "player.pause",
      paused: false,
      player: 1,
    });
  });

  it("rejects player.pause before the match starts and from non-players", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    expect(
      r.handle("c1", { t: "player.pause", paused: true })[0]?.message,
    ).toMatchObject({ t: "error", code: "not_playing" });

    r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });
    r.handle("v1", viewerJoin("watcher"));
    expect(
      r.handle("v1", { t: "player.pause", paused: true })[0]?.message,
    ).toMatchObject({ t: "error", code: "not_joined" });
    expect(
      r.handle("ghost", { t: "player.pause", paused: true })[0]?.message,
    ).toMatchObject({ t: "error", code: "not_joined" });
  });
});

describe("createRelay (input log, T30)", () => {
  it("stores the host's game.set and reflects it in room.state", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    r.handle("c2", join("c2", "bob"));

    const out = r.handle("c1", gameSet);
    const sets = out.filter((o) => o.message.t === "game.set");
    expect(sets.map((o) => o.connectionId).sort()).toEqual(["c1", "c2"]);
    const states = out.filter((o) => o.message.t === "room.state");
    expect(states.map((o) => o.connectionId).sort()).toEqual(["c1", "c2"]);
    for (const state of states) {
      expect(state.message).toMatchObject({
        t: "room.state",
        game: "gridlee",
        coreHash: "a".repeat(64),
        romHash: "c".repeat(64),
        dips: { Difficulty: "Medium" },
      });
    }
  });

  it("rejects game.set from a non-host", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    r.handle("c2", join("c2", "bob"));
    const out = r.handle("c2", gameSet);
    expect(out[0]?.message).toMatchObject({ t: "error", code: "not_host" });
  });

  it("stores the log when the last player goes without game.end (T81)", () => {
    const logs: ClosedLog[] = [];
    const r = createRelay({ verifier: fakeVerifier, onLogClosed: (log) => logs.push(log) });
    r.handle("c1", join("c1", "alice"));
    r.handle("c2", join("c2", "bob"));
    r.handle("v1", { ...join("v1", "carol"), role: "viewer" });
    r.handle("c1", gameSet);
    r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });
    r.input("c1", encodeInput({ version: 1, player: 0, ackFrame: 0, firstFrame: 2, inputs: [1, 1] }));
    r.input("c2", encodeInput({ version: 1, player: 1, ackFrame: 0, firstFrame: 2, inputs: [2, 2, 2, 2] }));
    r.leave("c1");
    expect(logs).toHaveLength(0);
    // Bob may not have heard yet that Alice left, so he sent no game.end.
    r.leave("c2");
    expect(logs).toHaveLength(1);
    const log = gunzipInputLog(logs[0]!.bytes);
    expect(log.frames).toEqual([[0, 0], [0, 0], [1, 2], [1, 2], [0, 2], [0, 2]]);
    expect(log.diagnostics?.left).toEqual([
      { slot: 0, frame: 4 },
      { slot: 1, frame: 6 },
    ]);
    expect(log.diagnostics?.viewers).toHaveLength(1);
    r.leave("v1");
    expect(logs).toHaveLength(1);
  });

  it("stores no log for a match nobody played, nor a second one after game.end (T81)", () => {
    const logs: ClosedLog[] = [];
    const r = createRelay({ verifier: fakeVerifier, onLogClosed: (log) => logs.push(log) });
    for (const plays of [false, true]) {
      r.handle("c1", join("c1", "alice"));
      r.handle("c1", gameSet);
      r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });
      if (plays) {
        r.input("c1", encodeInput({ version: 1, player: 0, ackFrame: 0, firstFrame: 2, inputs: [1] }));
        r.handle("c1", { t: "game.end", frame: 2 });
      }
      r.leave("c1");
      expect(logs).toHaveLength(plays ? 1 : 0);
    }
  });

  it("lets one user watch on two devices, both with the inputs (T82)", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    for (const id of ["v1", "v2"]) r.handle(id, { ...join(id, "carol"), role: "viewer" });
    r.handle("c1", gameSet);
    r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });
    const bytes = encodeInput({ version: 1, player: 0, ackFrame: 0, firstFrame: 2, inputs: [1] });
    expect(r.input("c1", bytes).map((o) => o.connectionId).sort()).toEqual(["v1", "v2"]);
  });

  it("keeps the viewers' reports in the log and forwards them to nobody (T80)", () => {
    const logs: ClosedLog[] = [];
    const r = createRelay({
      verifier: fakeVerifier,
      onLogClosed: (log) => logs.push(log),
      version: "rel",
    });
    const stats = {
      t: "viewer.stats",
      version: "page",
      frame: 1,
      newest: 2,
      steps: 120,
      refreshes: 120,
      stops: 0,
      longest: 17,
      busy: 2,
    };
    r.handle("c1", join("c1", "alice"));
    r.handle("v1", { ...join("v1", "early"), role: "viewer" });
    r.handle("c1", gameSet);
    expect(r.handle("v1", stats)).toEqual([]);
    r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });
    r.handle("v2", { ...join("v2", "late"), role: "viewer" });
    expect(r.handle("v1", stats)).toEqual([]);
    expect(r.handle("c1", stats)).toEqual([]);
    r.handle("c1", { t: "game.end", frame: 3 });
    expect(r.handle("v1", stats)).toEqual([]);

    const { diagnostics } = gunzipInputLog(logs[0]!.bytes);
    expect(diagnostics?.version).toBe("rel");
    expect(diagnostics?.viewers.map((v) => [v.version, v.samples.length])).toEqual([
      ["page", 1],
      [null, 0],
    ]);
  });

  it("records input frames and closes the log on the host's game.end", () => {
    const logs: ClosedLog[] = [];
    const r = createRelay({ verifier: fakeVerifier, onLogClosed: (log) => logs.push(log) });
    r.handle("c1", join("c1", "alice"));
    r.handle("c2", join("c2", "bob"));
    r.handle("c1", gameSet);
    r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });

    // frame 2: P1 mask 1, P2 mask 0x10; frame 3: P1 mask 4.
    r.input("c1", encodeInput({ version: 1, player: 0, ackFrame: 0, firstFrame: 2, inputs: [1, 4] }));
    r.input("c2", encodeInput({ version: 1, player: 1, ackFrame: 0, firstFrame: 2, inputs: [0x10, 0] }));

    const out = r.handle("c1", { t: "game.end", frame: 3 });
    expect(logs).toHaveLength(1);
    const log = logs[0]!;
    expect(log.room).toBe("r");
    expect(log.driver).toBe("gridlee");
    expect(log.mameCommit).toBe("b".repeat(40));
    expect(log.replayKey).toMatch(/^match\/r\/.+\.json\.gz$/);
    // T34: match identity + roster with user ids ride along on the ClosedLog.
    expect(log.romHash).toBe("c".repeat(64));
    expect(log.dips).toEqual({ Difficulty: "Medium" });
    expect(log.mode).toBe("coop");
    expect(log.players).toEqual([
      { slot: 0, userId: "alice", name: "player" },
      { slot: 1, userId: "bob", name: "player" },
    ]);

    const decoded = gunzipInputLog(log.bytes);
    expect(decoded.frames).toEqual([
      [0, 0],
      [0, 0],
      [1, 0x10],
      [4, 0],
    ]);
    expect(decoded.end).toEqual({
      frame: 3,
      // T32: no score.live was sent, so every seated slot defaults to 0.
      scores: [
        { slot: 0, score: 0 },
        { slot: 1, score: 0 },
      ],
    });

    // The room flips to ended for everyone.
    const states = out.filter((o) => o.message.t === "room.state");
    expect(states.map((o) => o.connectionId).sort()).toEqual(["c1", "c2"]);
    for (const state of states) {
      expect(state.message).toMatchObject({ t: "room.state", status: "ended" });
    }
  });

  it("stamps the match window from the injected clock (T34)", () => {
    const logs: ClosedLog[] = [];
    let now = 1_000;
    const r = createRelay({
      verifier: fakeVerifier,
      onLogClosed: (log) => logs.push(log),
      now: () => now,
    });
    r.handle("c1", join("c1", "alice"));
    r.handle("c1", gameSet);
    now = 2_000;
    r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });
    now = 5_000;
    r.handle("c1", { t: "game.end", frame: 1 });

    expect(logs[0]!.startedAt).toBe(new Date(2_000).toISOString());
    expect(logs[0]!.endedAt).toBe(new Date(5_000).toISOString());
  });

  it("freezes the verification roster at game.start (T34)", () => {
    const logs: ClosedLog[] = [];
    const r = createRelay({ verifier: fakeVerifier, onLogClosed: (l) => logs.push(l) });
    r.handle("c1", join("c1", "alice"));
    r.handle("c2", join("c2", "bob"));
    r.handle("c1", gameSet);
    r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });
    r.leave("c2"); // a peer drops mid-match
    r.handle("c1", { t: "game.end", frame: 1 });

    expect(logs[0]!.players).toEqual([
      { slot: 0, userId: "alice", name: "player" },
      { slot: 1, userId: "bob", name: "player" },
    ]);
  });

  it("never exposes match timestamps in outbound messages (T34)", () => {
    const r = createRelay({
      verifier: fakeVerifier,
      onLogClosed: () => {},
      now: () => 5_000,
    });
    const out: Outbound[] = [
      ...r.handle("c1", join("c1", "alice")),
      ...r.handle("c1", gameSet),
      ...r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 2 }),
      ...r.handle("c1", { t: "game.end", frame: 1 }),
    ];
    expect(out.length).toBeGreaterThan(0);
    expect(JSON.stringify(out)).not.toMatch(/startedAt|endedAt/);
  });

  it("rejects game.end from a non-host or a non-playing room", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    r.handle("c2", join("c2", "bob"));
    expect(r.handle("c1", { t: "game.end", frame: 0 })[0]?.message).toMatchObject({
      t: "error",
      code: "not_playing",
    });
    r.handle("c1", gameSet);
    r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });
    expect(r.handle("c2", { t: "game.end", frame: 0 })[0]?.message).toMatchObject({
      t: "error",
      code: "not_host",
    });
  });

  it("ignores binary input before the log is open", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    const bytes = encodeInput({ version: 1, player: 0, ackFrame: 0, firstFrame: 0, inputs: [1] });
    expect(r.input("c1", bytes)).toEqual([]);
  });

  it("records under the authenticated slot, not the packet's claimed player", () => {
    const logs: ClosedLog[] = [];
    const r = createRelay({ verifier: fakeVerifier, onLogClosed: (log) => logs.push(log) });
    r.handle("c1", join("c1", "alice")); // slot 0
    r.handle("c2", join("c2", "bob")); // slot 1
    r.handle("c1", gameSet);
    r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });

    // c1 (slot 0) forges a packet claiming to be player 1: dropped.
    r.input("c1", encodeInput({ version: 1, player: 1, ackFrame: 0, firstFrame: 2, inputs: [0x10, 0] }));
    // c2's genuine slot-1 packet is recorded.
    r.input("c2", encodeInput({ version: 1, player: 1, ackFrame: 0, firstFrame: 2, inputs: [0x20, 0] }));

    r.handle("c1", { t: "game.end", frame: 2 });
    const decoded = gunzipInputLog(logs[0]!.bytes);
    expect(decoded.frames).toEqual([
      [0, 0],
      [0, 0],
      [0, 0x20],
    ]);
  });

  it("lets a player start over in an ended room a viewer kept open (T57)", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    r.handle("v1", { ...join("v1", "vera"), role: "viewer" });
    r.handle("c1", gameSet);
    r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 0 });
    r.handle("c1", { t: "game.end", frame: 5 });
    r.leave("c1");

    const joined = r.handle("c2", join("c2", "alice"));
    expect(joined.find((o) => o.connectionId === "c2")?.message).toMatchObject({
      t: "room.state",
      status: "waiting",
    });
    r.handle("c2", gameSet);
    const started = r.handle("c2", { t: "game.start", startFrame: 0, inputDelay: 0 });
    expect(started.some((o) => o.message.t === "error")).toBe(false);
    expect(
      started.some((o) => o.connectionId === "v1" && o.message.t === "viewer.state"),
    ).toBe(true);
  });

  it("opens no log when the host never sent game.set", () => {
    const logs: ClosedLog[] = [];
    const r = createRelay({ verifier: fakeVerifier, onLogClosed: (log) => logs.push(log) });
    r.handle("c1", join("c1", "alice"));
    r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 0 });
    r.input("c1", encodeInput({ version: 1, player: 0, ackFrame: 0, firstFrame: 0, inputs: [1] }));
    const out = r.handle("c1", { t: "game.end", frame: 0 });

    expect(logs).toEqual([]);
    expect(out[0]?.message).toMatchObject({ t: "room.state", status: "ended" });
  });

  it("rejects game.set once the match has started", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    r.handle("c1", gameSet);
    r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 0 });
    const out = r.handle("c1", gameSet);
    expect(out[0]?.message).toMatchObject({ t: "error", code: "already_started" });
  });

  it("does not fan game.end out to peers", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    r.handle("c2", join("c2", "bob"));
    r.handle("c1", gameSet);
    r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 0 });
    const out = r.handle("c1", { t: "game.end", frame: 0 });
    expect(out.length).toBeGreaterThan(0);
    expect(out.every((o) => o.message.t === "room.state")).toBe(true);
  });
});

describe("createRelay (viewer fan-out, T31)", () => {
  const isBinary = (
    out: RelayOut,
  ): out is { connectionId: string; binary: Uint8Array } => "binary" in out;
  const viewerJoin = (token: string) =>
    ({ t: "room.join", room: "r", role: "viewer", token }) as const;

  function playing(players = 2) {
    const r = relay();
    for (let i = 1; i <= players; i++) r.handle(`c${i}`, join(`c${i}`, `p${i}`));
    r.handle("c1", gameSet);
    r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });
    return r;
  }

  it("fans a player's input to the other members, not the sender", () => {
    const r = playing();
    const bytes = encodeInput({
      version: 1,
      player: 0,
      ackFrame: 0,
      firstFrame: 2,
      inputs: [1, 4],
    });
    const out = r.input("c1", bytes);
    expect(out).toEqual([{ connectionId: "c2", binary: bytes }]);
  });

  it("fans a player's input to viewers and never echoes a viewer's own packet", () => {
    const r = playing();
    r.handle("v1", viewerJoin("w1"));
    const bytes = encodeInput({
      version: 1,
      player: 0,
      ackFrame: 0,
      firstFrame: 2,
      inputs: [1],
    });
    const out = r.input("c1", bytes);
    expect(out.map((o) => o.connectionId).sort()).toEqual(["c2", "v1"]);
    expect(out.every(isBinary)).toBe(true);

    // A viewer is not a seated player: its binary frame is dropped, not fanned.
    expect(r.input("v1", bytes)).toEqual([]);
  });

  it("does not fan out a packet claiming another slot", () => {
    const r = playing();
    r.handle("v1", viewerJoin("w1"));
    // c1 is slot 0; a packet claiming slot 1 must reach neither peers nor viewers.
    const forged = encodeInput({
      version: 1,
      player: 1,
      ackFrame: 0,
      firstFrame: 2,
      inputs: [0x10, 0x20],
    });
    expect(r.input("c1", forged)).toEqual([]);
  });

  it("does not fan input out before the match starts", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    r.handle("c2", join("c2", "bob"));
    const bytes = encodeInput({
      version: 1,
      player: 0,
      ackFrame: 0,
      firstFrame: 0,
      inputs: [1],
    });
    expect(r.input("c1", bytes)).toEqual([]);
  });

  const snapshotAt = (frame: number) => ({
    t: "viewer.snapshot" as const,
    frame,
    blobUrl: `http://relay/rooms/r/snapshot/${frame}`,
  });
  const requests = (out: RelayOut[]) =>
    out.flatMap((o) =>
      "message" in o && o.message.t === "viewer.snapshot.request" ? [o.connectionId] : [],
    );
  const starts = (out: RelayOut[]) =>
    out.flatMap((o) =>
      "message" in o && o.message.t === "viewer.state" ? [o.connectionId] : [],
    );
  /** Both players' inputs up to `last`. */
  function play(r: ReturnType<typeof relay>, last: number): void {
    for (const player of [0, 1]) {
      r.input(
        `c${player + 1}`,
        encodeInput({ version: 1, player, ackFrame: 0, firstFrame: last, inputs: [1] }),
      );
    }
  }

  it("hands a mid-match viewer state plus catch-up after the host's snapshot", () => {
    const r = playing();
    r.input(
      "c1",
      encodeInput({ version: 1, player: 0, ackFrame: 0, firstFrame: 2, inputs: [1, 4] }),
    );
    r.input(
      "c2",
      encodeInput({ version: 1, player: 1, ackFrame: 0, firstFrame: 2, inputs: [0x10, 0] }),
    );

    const joined = r.handle("v1", viewerJoin("w1"));
    expect(requests(joined)).toEqual(["c1"]);
    expect(starts(joined)).toEqual([]);
    const out = r.handle("c1", snapshotAt(1));
    const byId = out.filter((o) => o.connectionId === "v1");
    const state = byId.find((o) => o.message.t === "viewer.state");
    expect(state?.message).toMatchObject({
      t: "viewer.state",
      room: "r",
      driver: "gridlee",
      coreHash: "a".repeat(64),
      mameCommit: "b".repeat(40),
      romHash: "c".repeat(64),
      startFrame: 0,
      inputDelay: 2,
      players: [
        { slot: 0, name: "player" },
        { slot: 1, name: "player" },
      ],
      snapshot: { frame: 1, blobUrl: "http://relay/rooms/r/snapshot/1" },
    });

    const packets = (state?.frames ?? []).map((bytes) => decodeInput(bytes));
    expect(packets).toEqual([
      { version: 1, player: 0, ackFrame: 0, firstFrame: 2, inputs: [1, 4] },
      { version: 1, player: 1, ackFrame: 0, firstFrame: 2, inputs: [0x10, 0] },
    ]);
  });

  it("asks the host once for all viewers that wait, and starts them together (T74)", () => {
    const r = playing();
    play(r, 500);
    expect(requests(r.handle("v1", viewerJoin("w1")))).toEqual(["c1"]);
    expect(requests(r.handle("v2", viewerJoin("w2")))).toEqual([]);
    expect(starts(r.handle("c1", snapshotAt(500)))).toEqual(["v1", "v2"]);
    // Nobody waits any more, so a further snapshot reaches nobody.
    expect(r.handle("c1", snapshotAt(501))).toEqual([]);
  });

  it("reuses a recent snapshot and asks for a new one when it is old (T74)", () => {
    const r = playing();
    play(r, 500);
    r.handle("v1", viewerJoin("w1"));
    r.handle("c1", snapshotAt(500));

    play(r, 800);
    const soon = r.handle("v2", viewerJoin("w2"));
    expect(starts(soon)).toEqual(["v2"]);
    expect(requests(soon)).toEqual([]);

    play(r, 801);
    const later = r.handle("v3", viewerJoin("w3"));
    expect(starts(later)).toEqual([]);
    expect(requests(later)).toEqual(["c1"]);
  });

  it("asks the next host when the first leaves without answering (T74)", () => {
    const r = playing();
    play(r, 500);
    r.handle("v1", viewerJoin("w1"));
    expect(requests(r.leave("c1"))).toEqual(["c2"]);
    const out = r.handle("c2", snapshotAt(500));
    expect(starts(out)).toEqual(["v1"]);
    expect(out.some((o) => o.message.t === "player.left")).toBe(true);
  });

  it("asks nobody when the waiting viewer has left (T74)", () => {
    const r = playing();
    play(r, 500);
    r.handle("v1", viewerJoin("w1"));
    r.leave("v1");
    expect(requests(r.leave("c1"))).toEqual([]);
  });

  it("serves a viewer that could not load its snapshot, but no player (T74)", () => {
    const r = playing();
    play(r, 500);
    r.handle("v1", viewerJoin("w1"));
    r.handle("c1", snapshotAt(500));
    const request = { t: "viewer.snapshot.request" as const };
    expect(starts(r.handle("v1", request))).toEqual(["v1"]);
    play(r, 900);
    expect(requests(r.handle("v1", request))).toEqual(["c1"]);
    expect(r.handle("c2", request)).toEqual([]);
  });

  it("gates viewer.snapshot on host and a playing room", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    r.handle("c2", join("c2", "bob"));
    const snapshot = {
      t: "viewer.snapshot" as const,
      frame: 1,
      blobUrl: "http://relay/snap",
    };
    expect(r.handle("c1", snapshot)[0]?.message).toMatchObject({
      t: "error",
      code: "not_playing",
    });
    r.handle("c1", gameSet);
    r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 0 });
    expect(r.handle("c2", snapshot)[0]?.message).toMatchObject({
      t: "error",
      code: "not_host",
    });
  });

  it("resends recorded inputs to a stalled player on input.request", () => {
    const r = playing();
    r.input(
      "c1",
      encodeInput({ version: 1, player: 0, ackFrame: 0, firstFrame: 2, inputs: [1, 4] }),
    );
    r.input(
      "c2",
      encodeInput({ version: 1, player: 1, ackFrame: 0, firstFrame: 2, inputs: [0x10, 0] }),
    );

    const out = r.handle("c2", { t: "input.request", fromFrame: 0 });
    expect(out).toHaveLength(1);
    expect(out[0]?.message).toEqual({ t: "input.resync", fromFrame: 0 });
    const packets = (out[0]?.frames ?? []).map((b) => decodeInput(b));
    expect(packets).toEqual([
      { version: 1, player: 0, ackFrame: 0, firstFrame: 0, inputs: [0, 0, 1, 4] },
      { version: 1, player: 1, ackFrame: 0, firstFrame: 0, inputs: [0, 0, 0x10, 0] },
    ]);
  });

  it("rejects input.request from a non-player or a non-playing room", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    expect(r.handle("c1", { t: "input.request", fromFrame: 0 })[0]?.message).toMatchObject({
      t: "error",
      code: "not_playing",
    });
    r.handle("v1", viewerJoin("w1"));
    r.handle("c1", gameSet);
    r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 0 });
    expect(
      r.handle("v1", { t: "input.request", fromFrame: 0 })[0]?.message,
    ).toMatchObject({ t: "error", code: "not_joined" });
  });

  it("re-sends viewer.state to viewers on game.start", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    r.handle("v1", viewerJoin("w1"));
    r.handle("c1", gameSet);
    const out = r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });
    const states = out.filter(
      (o) => o.connectionId === "v1" && o.message.t === "viewer.state",
    );
    expect(states).toHaveLength(1);
  });
});

describe("createRelay (LiveKit A/V, T41)", () => {
  const livekit = {
    url: "wss://livekit.example.test",
    apiKey: "APIkey123",
    apiSecret: "supersecret_at_least_32_chars_long",
  };
  function relayWithLivekit() {
    return createRelay({ verifier: fakeVerifier, livekit });
  }
  const viewerJoin = (token: string) => ({
    t: "room.join" as const,
    room: "r",
    role: "viewer" as const,
    token,
  });
  function decode(token: string): Record<string, unknown> {
    return JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8"));
  }
  function playing() {
    const r = relayWithLivekit();
    r.handle("c1", join("c1", "alice"));
    r.handle("c2", join("c2", "bob"));
    r.handle("v1", viewerJoin("watcher"));
    r.handle("c1", gameSet);
    r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });
    return r;
  }

  it("fans video.set out and sends each member its own credentials", () => {
    const r = playing();
    const out = r.handle("c1", { t: "video.set", enabled: true });

    const toggles = out.filter((o) => o.message.t === "video.set");
    expect(toggles.map((o) => o.connectionId).sort()).toEqual(["c1", "c2", "v1"]);
    for (const toggle of toggles) {
      expect(toggle.message).toEqual({ t: "video.set", enabled: true });
    }

    const access = out.filter((o) => o.message.t === "livekit.access");
    expect(access.map((o) => o.connectionId).sort()).toEqual(["c1", "c2", "v1"]);
    const byId = byConnection(access);
    // The host publishes; players and viewers subscribe only. Identity is the
    // join-token sub, unique per room.
    expect(decode((byId.c1!.message as { token: string }).token)).toMatchObject({
      sub: "alice",
      video: { room: "r", roomJoin: true, canPublish: true, canSubscribe: true },
    });
    expect(decode((byId.c2!.message as { token: string }).token).video).toMatchObject({
      canPublish: false,
    });
    expect(decode((byId.v1!.message as { token: string }).token)).toMatchObject({
      sub: "watcher",
      video: { canPublish: false, canSubscribe: true },
    });
    expect((byId.v1!.message as { url: string }).url).toBe(livekit.url);
  });

  it("disabling flips the flag without sending credentials", () => {
    const r = playing();
    r.handle("c1", { t: "video.set", enabled: true });
    const out = r.handle("c1", { t: "video.set", enabled: false });
    expect(out.filter((o) => o.message.t === "video.set")).toHaveLength(3);
    expect(out.filter((o) => o.message.t === "livekit.access")).toHaveLength(0);
  });

  it("rejects video.set from a non-host, a viewer, or before start", () => {
    const r = playing();
    expect(
      r.handle("c2", { t: "video.set", enabled: true })[0]?.message,
    ).toMatchObject({ t: "error", code: "not_host" });
    expect(
      r.handle("v1", { t: "video.set", enabled: true })[0]?.message,
    ).toMatchObject({ t: "error", code: "not_joined" });

    const fresh = relayWithLivekit();
    fresh.handle("c1", join("c1", "alice"));
    expect(
      fresh.handle("c1", { t: "video.set", enabled: true })[0]?.message,
    ).toMatchObject({ t: "error", code: "not_playing" });
  });

  it("rejects video.set when LiveKit is not configured", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });
    expect(
      r.handle("c1", { t: "video.set", enabled: true })[0]?.message,
    ).toMatchObject({ t: "error", code: "unsupported" });
  });

  it("gives a late viewer the video flag and its credentials", () => {
    const r = playing();
    r.handle("c1", { t: "video.set", enabled: true });
    const out = r.handle("v2", { t: "room.join", room: "r", role: "viewer", token: "late" });
    const started = r.handle("c1", {
      t: "viewer.snapshot",
      frame: 1,
      blobUrl: "http://relay/snap",
    });
    const state = started.find(
      (o) => o.connectionId === "v2" && o.message.t === "viewer.state",
    );
    expect(state?.message).toMatchObject({ t: "viewer.state", video: true });
    const access = out.find(
      (o) => o.connectionId === "v2" && o.message.t === "livekit.access",
    );
    expect(decode((access!.message as { token: string }).token).sub).toBe("late");
  });
});

describe("createRelay (score.live, T32)", () => {
  function playing(withViewer = false) {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    r.handle("c2", join("c2", "bob"));
    if (withViewer) {
      r.handle("v1", { t: "room.join", room: "r", role: "viewer", token: "watcher" });
    }
    r.handle("c1", gameSet);
    r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 2 });
    return r;
  }

  it("stamps the sender slot and fans out to every member, the sender included", () => {
    const r = playing(true);
    const out = r.handle("c2", { t: "score.live", player: 0, score: 123, frame: 90 });
    expect(out.map((o) => o.connectionId).sort()).toEqual(["c1", "c2", "v1"]);
    for (const entry of out) {
      // The client-supplied player (0) is overwritten with c2's own slot (1).
      expect(entry.message).toEqual({
        t: "score.live",
        player: 1,
        score: 123,
        frame: 90,
      });
    }
  });

  it("writes the latest score per slot into the closed log's end.scores", () => {
    const logs: ClosedLog[] = [];
    const r = createRelay({ verifier: fakeVerifier, onLogClosed: (log) => logs.push(log) });
    r.handle("c1", join("c1", "alice"));
    r.handle("c2", join("c2", "bob"));
    r.handle("c1", gameSet);
    r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 0 });
    r.handle("c1", { t: "score.live", score: 5, frame: 30 });
    r.handle("c1", { t: "score.live", score: 8, frame: 60 });
    r.handle("c2", { t: "score.live", score: 9, frame: 60 });
    r.handle("c1", { t: "game.end", frame: 60 });
    expect(gunzipInputLog(logs[0]!.bytes).end.scores).toEqual([
      { slot: 0, score: 8 },
      { slot: 1, score: 9 },
    ]);
  });

  it("rejects score.live before the match starts and from a viewer", () => {
    const r = relay();
    r.handle("c1", join("c1", "alice"));
    r.handle("v1", { t: "room.join", room: "r", role: "viewer", token: "watcher" });
    expect(r.handle("c1", { t: "score.live", score: 1, frame: 0 })[0]?.message).toMatchObject({
      t: "error",
      code: "not_playing",
    });
    r.handle("c1", { t: "game.start", startFrame: 0, inputDelay: 0 });
    expect(r.handle("v1", { t: "score.live", score: 1, frame: 0 })[0]?.message).toMatchObject({
      t: "error",
      code: "not_joined",
    });
  });
});
