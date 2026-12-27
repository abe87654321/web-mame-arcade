import { describe, expect, it, vi } from "vitest";
import type { GameEntry } from "../catalogue";
import {
  createArcadeClient,
  lobbyRooms,
  newPlayId,
  newRoomId,
  type RelayRoom,
} from "./arcade-client";

const game = (driver: string) => ({ driver, title: driver, maxPlayers: 2 }) as GameEntry;
const games = [game("raiden"), game("raiden2")];
const room = (over: Partial<RelayRoom>): RelayRoom => ({
  room: "raiden-1",
  driver: null,
  status: "waiting",
  players: [{ slot: 0, name: "alice" }],
  viewers: 0,
  ...over,
});

describe("lobbyRooms (T59)", () => {
  it("finds the game from the relay, or from the room id while the host loads", () => {
    const rooms = [
      room({ room: "raiden2-ab" }),
      room({ room: "demo", driver: "raiden" }),
      room({ room: "demo2" }),
    ];
    expect(lobbyRooms(rooms, games, null).map((r) => [r.id, r.driver])).toEqual([
      ["raiden2-ab", "raiden2"],
      ["demo", "raiden"],
    ]);
  });

  it("offers a seat only while one is free and the match has not started", () => {
    const full = room({
      players: [{ slot: 0, name: "alice" }, { slot: 1, name: "bob" }],
    });
    const joins = [room({}), full, room({ status: "playing" })];
    expect(lobbyRooms(joins, games, "eve").map((r) => [r.canJoin, r.canWatch])).toEqual([
      [true, true],
      [false, true],
      [false, true],
    ]);
  });

  it("does not let a player take over their own seat from another window", () => {
    expect(lobbyRooms([room({})], games, "alice")[0]).toMatchObject({
      mine: true,
      canJoin: false,
      canWatch: false,
    });
  });

  it("lists a stream under its own id, to join and to watch", () => {
    const stream = room({ room: "raiden-1~stream" });
    expect(lobbyRooms([stream], games, null)[0]).toMatchObject({
      id: "raiden-1",
      stream: true,
      canJoin: true,
      canWatch: true,
    });
  });

  it("keeps the second seat free while a third person sits outside the game (T61)", () => {
    const players = [
      { slot: 0, name: "alice" },
      { slot: 2, name: "carol" },
    ];
    expect(lobbyRooms([room({ players })], games, "bob")[0]).toMatchObject({ canJoin: true });
  });
});

describe("arcade client (T59)", () => {
  const answer = (status: number, body: string) =>
    vi.fn(async () => new Response(body, { status })) as unknown as typeof fetch;

  it("passes on the server's error code", async () => {
    const client = createArcadeClient({
      relayHttpUrl: undefined,
      fetch: answer(401, '{"error":"invalid_login"}'),
    });
    await expect(client.signIn("a", "b")).rejects.toMatchObject({ code: "invalid_login" });
  });

  it("calls a proxy's answer for a stopped service unreachable", async () => {
    for (const fetch of [
      answer(500, ""),
      answer(200, "<html>"),
      vi.fn(async () => Promise.reject(new TypeError("refused"))) as unknown as typeof globalThis.fetch,
    ]) {
      const client = createArcadeClient({ relayHttpUrl: "http://relay", fetch });
      await expect(client.rooms("t")).rejects.toMatchObject({ code: "unreachable" });
    }
  });

  it("makes ids the API and the room list accept", () => {
    expect(newPlayId()).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    expect(newRoomId("raiden")).toMatch(/^raiden-[0-9a-f]{8}$/);
  });
});
