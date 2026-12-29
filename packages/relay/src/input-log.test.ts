import { describe, expect, it } from "vitest";
import { decodeInputLog, encodeInputLog, type InputPacket } from "@wma/protocol";
import {
  InputLogRecorder,
  gzipInputLog,
  gunzipInputLog,
  inputLogKey,
  type LogStart,
} from "./input-log";

const HASH = "a".repeat(64);
const COMMIT = "b".repeat(40);

const meta = {
  driver: "gridlee",
  coreHash: HASH,
  romHash: HASH,
  mameCommit: COMMIT,
  dips: { Difficulty: "Medium" },
};

function start(overrides: Partial<LogStart> = {}): LogStart {
  return {
    frame: 0,
    inputDelay: 2,
    players: [
      { slot: 0, name: "alice" },
      { slot: 1, name: "bob" },
    ],
    ...overrides,
  };
}

function packet(
  player: number,
  firstFrame: number,
  inputs: number[],
): InputPacket {
  return { version: 1, player, ackFrame: 0, firstFrame, inputs };
}

describe("InputLogRecorder", () => {
  it("closes into dense frames aligned to the players order", () => {
    const rec = new InputLogRecorder("r1", meta, start());
    rec.append(packet(0, 2, [1, 4]));
    rec.append(packet(1, 2, [0, 0x10]));
    const log = rec.close(3, [{ slot: 0, score: 7 }], 0, 1000);

    expect(log.room).toBe("r1");
    expect(log.meta.mode).toBe("coop");
    expect(log.meta.core_hash).toBe(HASH);
    expect(log.start.players).toEqual([
      { slot: 0, name: "alice" },
      { slot: 1, name: "bob" },
    ]);
    expect(log.start.start_state_key).toBeNull();
    expect(log.end).toEqual({ frame: 3, scores: [{ slot: 0, score: 7 }] });
    expect(log.frames).toEqual([
      [0, 0],
      [0, 0],
      [1, 0],
      [4, 0x10],
    ]);
  });

  it("keeps the first mask for a repeated (frame, slot)", () => {
    const rec = new InputLogRecorder("r1", meta, start());
    rec.append(packet(0, 2, [0x10]));
    rec.append(packet(0, 2, [0x20]));
    const log = rec.close(2, [], 0, 1000);
    expect(log.frames[2]).toEqual([0x10, 0]);
  });

  it("ignores frames before start.frame", () => {
    const rec = new InputLogRecorder("r1", meta, start({ frame: 5 }));
    expect(rec.append(packet(0, 0, [0x10, 0x20, 0x40, 0x80, 0x01]))).toBe(false);
    const log = rec.close(5, [], 0, 1000);
    expect(log.frames).toEqual([[0, 0]]);
  });

  it("forces the input delay window neutral", () => {
    const rec = new InputLogRecorder("r1", meta, start());
    rec.append(packet(0, 0, [0x10, 0x10, 0x10]));
    const log = rec.close(2, [], 0, 1000);
    expect(log.frames).toEqual([
      [0, 0],
      [0, 0],
      [0x10, 0],
    ]);
  });

  it("reports solo for a one-player log", () => {
    const rec = new InputLogRecorder("r1", meta, start({ players: [{ slot: 0, name: "solo" }] }));
    const log = rec.close(0, [], 0, 1000);
    expect(log.meta.mode).toBe("solo");
  });

  it("drops appends after close", () => {
    const rec = new InputLogRecorder("r1", meta, start());
    rec.close(0, [], 0, 1000);
    expect(rec.append(packet(0, 1, [1]))).toBe(false);
  });
});

describe("InputLogRecorder.since / lastFrame", () => {
  it("reports start.frame - 1 before any input", () => {
    const rec = new InputLogRecorder("r1", meta, start({ frame: 5 }));
    expect(rec.lastFrame()).toBe(4);
    expect(rec.since(0)).toEqual([]);
  });

  it("reports the highest recorded frame", () => {
    const rec = new InputLogRecorder("r1", meta, start());
    rec.append(packet(0, 0, [1, 2]));
    rec.append(packet(1, 2, [0x10, 0x20, 0x40]));
    expect(rec.lastFrame()).toBe(4);
  });

  it("re-encodes dense frames per slot from a floor, gaps and delay neutral", () => {
    const rec = new InputLogRecorder("r1", meta, start());
    rec.append(packet(0, 0, [0x1, 0x2, 0x3, 0x4]));
    rec.append(packet(1, 2, [0x10, 0x20]));
    const packets = rec.since(0);
    expect(packets).toEqual([
      { version: 1, player: 0, ackFrame: 0, firstFrame: 0, inputs: [0, 0, 0x3, 0x4] },
      { version: 1, player: 1, ackFrame: 0, firstFrame: 0, inputs: [0, 0, 0x10, 0x20] },
    ]);
  });

  it("never invents inputs a player has not sent yet (T57)", () => {
    const rec = new InputLogRecorder("r1", meta, start());
    rec.append(packet(0, 0, [0, 0, 1, 1, 1, 1]));
    rec.append(packet(1, 0, [0, 0, 2]));
    expect(rec.since(2).map((p) => [p.player, p.inputs])).toEqual([
      [0, [1, 1, 1, 1]],
      [1, [2]],
    ]);
  });

  it("fills a departed player with no buttons and ignores its late packets (T57)", () => {
    const rec = new InputLogRecorder("r1", meta, start());
    rec.append(packet(0, 0, [0, 0, 1, 1, 1, 1]));
    rec.append(packet(1, 0, [0, 0, 2]));
    expect(rec.leave(1)).toBe(3);
    expect(rec.append(packet(1, 2, [2, 2, 2]))).toBe(false);
    expect(rec.since(2)[1]?.inputs).toEqual([2, 0, 0, 0]);
    expect(rec.departed()).toEqual([{ slot: 1, frame: 3 }]);
  });

  it("puts a departure before any input after the delay window (T57)", () => {
    expect(new InputLogRecorder("r1", meta, start()).leave(1)).toBe(2);
  });

  it("chunks long ranges into MAX_FRAMES packets", () => {
    const rec = new InputLogRecorder(
      "r1",
      meta,
      start({ inputDelay: 0, players: [{ slot: 0, name: "alice" }] }),
    );
    rec.append(packet(0, 0, Array.from({ length: 20 }, (_, i) => i + 1)));
    const packets = rec.since(0);
    expect(packets.map((p) => [p.firstFrame, p.inputs.length])).toEqual([
      [0, 8],
      [8, 8],
      [16, 4],
    ]);
    expect(packets[2]?.inputs).toEqual([17, 18, 19, 20]);
  });

  it("starts at the requested floor", () => {
    const rec = new InputLogRecorder(
      "r1",
      meta,
      start({ inputDelay: 0, players: [{ slot: 0, name: "alice" }] }),
    );
    rec.append(packet(0, 0, [1, 2, 3, 4, 5]));
    const packets = rec.since(3);
    expect(packets).toEqual([
      { version: 1, player: 0, ackFrame: 0, firstFrame: 3, inputs: [4, 5] },
    ]);
  });
});

describe("InputLogRecorder viewers (T80)", () => {
  const sample = {
    frame: 1,
    newest: 2,
    steps: 120,
    refreshes: 120,
    stops: 1,
    longest: 50,
    busy: 3.5,
  };
  const stats = { t: "viewer.stats" as const, version: "abc", ...sample };

  it("keeps each viewer's reports next to how far the match was", () => {
    const rec = new InputLogRecorder("r1", meta, start(), "rel");
    rec.addViewer(4);
    rec.addViewer(5);
    rec.append(packet(0, 0, [0, 0, 0, 1]));
    rec.viewerStats(4, stats);
    rec.addViewer(4);
    rec.viewerStats(9, stats);
    const log = decodeInputLog(encodeInputLog(rec.close(3, [], 0, 1000)));
    expect(log.diagnostics).toEqual({
      version: "rel",
      started: "1970-01-01T00:00:00.000Z",
      ended: "1970-01-01T00:00:01.000Z",
      left: [],
      viewers: [
        { viewer: 4, version: "abc", joined: 0, samples: [{ relay: 3, ...sample }] },
        { viewer: 5, version: null, joined: 0, samples: [] },
      ],
    });
  });

  it("does not let a log grow without end", () => {
    const rec = new InputLogRecorder("r1", meta, start());
    for (let viewer = 4; viewer < 100; viewer++) rec.addViewer(viewer);
    for (let i = 0; i < 2000; i++) rec.viewerStats(4, { ...stats, frame: i });
    const { viewers } = rec.close(3, [], 0, 1000).diagnostics!;
    expect(viewers).toHaveLength(16);
    expect(viewers[0]!.samples).toHaveLength(900);
    expect(viewers[0]!.samples.at(-1)!.frame).toBe(1999);
  });
});

describe("log artifact", () => {
  it("gzip round-trips through the stored encoding", () => {
    const rec = new InputLogRecorder("r1", meta, start());
    rec.append(packet(0, 2, [1, 2]));
    const log = rec.close(3, [], 0, 1000);
    const bytes = gzipInputLog(log);
    expect(bytes[0]).toBe(0x1f);
    expect(bytes[1]).toBe(0x8b);
    expect(gunzipInputLog(bytes)).toEqual(log);
  });

  it("builds a namespaced object key", () => {
    expect(inputLogKey("r1", "abc")).toBe("match/r1/abc.json.gz");
  });
});
