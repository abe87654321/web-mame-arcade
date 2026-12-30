import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join as pjoin } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app";
import { hashPassword } from "./password";
import type { PgPool } from "./pg";

const SECRET = "test-api-secret";
const query = vi.fn();
const pool: PgPool = {
  async query(sql, params) {
    return query(sql, params) as Promise<{ rows: unknown[] }>;
  },
  async connect() {
    return {
      query: async (sql, params) =>
        query(sql, params) as Promise<{ rows: unknown[] }>,
      release() {},
    };
  },
  async end() {},
};

let app: FastifyInstance;
beforeEach(() => {
  query.mockReset();
  app = buildApp({ pool, secret: SECRET, now: () => 1_700_000_000 });
});

const userRow = {
  id: "5",
  name: "alice",
  password_hash: "scrypt$aa$bb",
  country: null,
};

describe("health", () => {
  it("returns ok", async () => {
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  });
});

describe("POST /api/auth/register", () => {
  it("creates a user and returns a relay-verifiable token", async () => {
    query.mockResolvedValueOnce({ rows: [userRow] });
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { name: "alice", password: "password123" },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.user).toEqual({ id: "5", name: "alice" });

    const { createHs256Verifier } = await import("@wma/relay");
    const claims = createHs256Verifier(SECRET, {
      now: () => 1_700_000_000,
    }).verify(body.token);
    expect(claims).toEqual({ sub: "5", name: "alice", exp: 1_700_000_000 + 30 * 86_400 });
  });

  it("rejects a short password", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { name: "alice", password: "short" },
    });
    expect(res.statusCode).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });

  it("returns 409 on a duplicate name", async () => {
    query.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: "23505" }));
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { name: "alice", password: "password123" },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "name_taken" });
  });
});

describe("POST /api/auth/login", () => {
  it("returns a token for correct credentials", async () => {
    const passwordHash = await hashPassword("password123");
    query.mockResolvedValueOnce({ rows: [{ ...userRow, password_hash: passwordHash }] });
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { name: "alice", password: "password123" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().user).toEqual({ id: "5", name: "alice" });
  });

  it("returns 401 for a wrong password", async () => {
    const passwordHash = await hashPassword("password123");
    query.mockResolvedValueOnce({ rows: [{ ...userRow, password_hash: passwordHash }] });
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { name: "alice", password: "not-the-password" },
    });
    expect(res.statusCode).toBe(401);
  });

  it("returns 401 for an unknown user", async () => {
    query.mockResolvedValueOnce({ rows: [] });
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { name: "ghost", password: "password123" },
    });
    expect(res.statusCode).toBe(401);
  });
});

describe("GET /api/games", () => {
  it("lists the catalogue", async () => {
    query.mockResolvedValueOnce({
      rows: [
        {
          id: 1,
          driver: "gridlee",
          title: "Gridlee",
          core_version: "c".repeat(64),
          supports_save: true,
          netplay_mode: "lockstep",
          max_players: 2,
          rom_licensed: true,
        },
      ],
    });
    const res = await app.inject({ method: "GET", url: "/api/games" });
    expect(res.statusCode).toBe(200);
    expect(res.json().games[0]).toMatchObject({ driver: "gridlee", title: "Gridlee" });
  });
});

const matchRow = {
  id: "9",
  game_id: 1,
  driver: "gridlee",
  mode: "solo",
  core_version: "c".repeat(64),
  mame_commit: "b".repeat(40),
  rom_hash: "d".repeat(64),
  dip_settings: {},
  started_at: "2026-01-01T00:00:00.000Z",
  ended_at: "2026-01-01T00:05:00.000Z",
  replay_key: "match/r/1.json.gz",
  status: "verified",
};

describe("GET /api/matches/:id", () => {
  it("returns match detail", async () => {
    query
      .mockResolvedValueOnce({ rows: [matchRow] })
      .mockResolvedValueOnce({ rows: [{ slot: 0, user_id: "5", name: "alice" }] })
      .mockResolvedValueOnce({
        rows: [{ user_id: "5", score: "100", verified_at: "2026-01-01T00:06:00.000Z" }],
      });
    const res = await app.inject({ method: "GET", url: "/api/matches/9" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.match).toMatchObject({ id: "9", driver: "gridlee" });
    expect(body.players).toEqual([{ slot: 0, userId: "5", name: "alice" }]);
    expect(body.scores[0]).toEqual({
      userId: "5",
      score: "100",
      verifiedAt: "2026-01-01T00:06:00.000Z",
    });
  });

  it("404s an unknown match", async () => {
    query.mockResolvedValueOnce({ rows: [] });
    const res = await app.inject({ method: "GET", url: "/api/matches/9" });
    expect(res.statusCode).toBe(404);
  });

  it("400s a non-numeric id", async () => {
    const res = await app.inject({ method: "GET", url: "/api/matches/abc" });
    expect(res.statusCode).toBe(400);
  });
});

describe("GET /api/matches/:id/replay", () => {
  it("returns the replay key and url", async () => {
    query
      .mockResolvedValueOnce({ rows: [matchRow] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    const res = await app.inject({ method: "GET", url: "/api/matches/9/replay" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      matchId: "9",
      replayKey: "match/r/1.json.gz",
      url: "/api/replays/match%2Fr%2F1.json.gz",
    });
  });

  it("404s when the match has no replay", async () => {
    query
      .mockResolvedValueOnce({ rows: [{ ...matchRow, replay_key: null }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    const res = await app.inject({ method: "GET", url: "/api/matches/9/replay" });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "no_replay" });
  });
});

describe("GET /api/leaderboards/:driver", () => {
  const gameRow = {
    id: 1,
    driver: "gridlee",
    title: "Gridlee",
    core_version: "c".repeat(64),
    supports_save: true,
    netplay_mode: "lockstep",
    max_players: 2,
    rom_licensed: true,
  };

  it("returns the best verified score per user with replay links", async () => {
    query
      .mockResolvedValueOnce({ rows: [gameRow] })
      .mockResolvedValueOnce({
        rows: [
          {
            score: "100",
            user_id: "5",
            user_name: "alice",
            match_id: "9",
            replay_key: "match/r/1.json.gz",
            verified_at: "2026-01-01T00:06:00.000Z",
          },
          {
            score: "80",
            user_id: "5",
            user_name: "alice",
            match_id: "8",
            replay_key: null,
            verified_at: "2025-12-01T00:06:00.000Z",
          },
        ],
      });
    const res = await app.inject({ method: "GET", url: "/api/leaderboards/gridlee" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.period).toBe("all");
    expect(body.entries).toEqual([
      {
        rank: 1,
        userId: "5",
        name: "alice",
        score: "100",
        matchId: "9",
        replayUrl: "/api/replays/match%2Fr%2F1.json.gz",
        achievedAt: "2026-01-01T00:06:00.000Z",
      },
    ]);
  });

  it("computes a 'since' timestamp for period boards", async () => {
    query
      .mockResolvedValueOnce({ rows: [gameRow] })
      .mockResolvedValueOnce({ rows: [] });
    const res = await app.inject({
      method: "GET",
      url: "/api/leaderboards/gridlee?period=day",
    });
    expect(res.statusCode).toBe(200);
    const [, params] = query.mock.calls[1]!;
    expect(params[0]).toBe(1);
    expect(typeof params[1]).toBe("string");
  });

  it("404s an unknown driver and 400s a bad period", async () => {
    query.mockResolvedValueOnce({ rows: [] });
    const missing = await app.inject({ method: "GET", url: "/api/leaderboards/nope" });
    expect(missing.statusCode).toBe(404);

    query.mockReset();
    const bad = await app.inject({
      method: "GET",
      url: "/api/leaderboards/gridlee?period=hour",
    });
    expect(bad.statusCode).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });
});

describe("GET /api/replays/:key", () => {
  it("404s with a clear code when no log dir is configured", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/replays/" + encodeURIComponent("match/r/1.json.gz"),
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "replays_not_configured" });
  });

  it("serves a stored artifact and rejects traversal", async () => {
    const dir = await mkdtemp(pjoin(tmpdir(), "wma-replays-"));
    try {
      await mkdir(pjoin(dir, "match/r"), { recursive: true });
      await writeFile(pjoin(dir, "match/r/1.json.gz"), Buffer.from([1, 2, 3]));
      const withDir = buildApp({ pool, secret: SECRET, logDir: dir });

      const ok = await withDir.inject({
        method: "GET",
        url: "/api/replays/" + encodeURIComponent("match/r/1.json.gz"),
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.headers["content-type"]).toContain("application/gzip");
      expect(new Uint8Array(ok.rawPayload)).toEqual(new Uint8Array([1, 2, 3]));

      const traversal = await withDir.inject({
        method: "GET",
        url: "/api/replays/" + encodeURIComponent("../../etc/passwd"),
      });
      expect(traversal.statusCode).toBe(404);
      expect(traversal.json()).toEqual({ error: "no_replay" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("lobby plays (T59)", () => {
  const id = "3f2b8a52-6a0e-4c0e-9f0a-0d9f8f3f1a11";
  const auth = async (sub = "5", now = 1_700_000_000) => {
    const { issueSessionToken } = await import("./jwt");
    const { token } = issueSessionToken({ sub, name: "alice", secret: SECRET, ttlSec: 60, now });
    return { authorization: `Bearer ${token}` };
  };
  const game = { id: 3, driver: "raiden", title: "Raiden" };
  const payload = { driver: "raiden", mode: "solo", score: 1200 };

  it("stores a play for the token's user", async () => {
    query.mockResolvedValueOnce({ rows: [game] }).mockResolvedValueOnce({ rows: [] });
    const res = await app.inject({
      method: "PUT", url: `/api/plays/${id}`, headers: await auth(), payload,
    });
    expect(res.statusCode).toBe(204);
    expect(query.mock.calls[1]![0]).toContain("INSERT INTO plays");
    expect(query.mock.calls[1]![1]).toEqual([id, 5n, 3, "solo", 1200]);
  });

  it("refuses a missing, forged, expired or non-account token", async () => {
    const good = (await auth()).authorization;
    for (const authorization of [
      undefined,
      `${good}x`,
      (await auth("5", 1_600_000_000)).authorization,
      (await auth("alice")).authorization,
    ]) {
      const res = await app.inject({
        method: "PUT", url: `/api/plays/${id}`, payload,
        headers: authorization ? { authorization } : {},
      });
      expect(res.statusCode).toBe(401);
    }
    expect(query).not.toHaveBeenCalled();
  });

  it("refuses a bad id, mode or score", async () => {
    for (const [url, body] of [
      ["/api/plays/1", payload],
      [`/api/plays/${id}`, { ...payload, mode: "watch" }],
      [`/api/plays/${id}`, { ...payload, score: -1 }],
      [`/api/plays/${id}`, { ...payload, score: "9" }],
    ] as const) {
      const res = await app.inject({ method: "PUT", url, headers: await auth(), payload: body });
      expect(res.statusCode).toBe(400);
    }
  });

  it("answers 401 when the token's account no longer exists", async () => {
    query
      .mockResolvedValueOnce({ rows: [game] })
      .mockRejectedValueOnce(Object.assign(new Error("fk"), { code: "23503" }));
    const res = await app.inject({
      method: "PUT", url: `/api/plays/${id}`, headers: await auth(), payload,
    });
    expect(res.statusCode).toBe(401);
  });

  it("lists my games, with null for a score that cannot be read", async () => {
    query.mockResolvedValueOnce({
      rows: [
        { driver: "twinbee", plays: "2", best: "5000", rank: "1", last_played: "t2" },
        { driver: "raiden", plays: "1", best: null, rank: null, last_played: "t1" },
      ],
    });
    const res = await app.inject({ url: "/api/me/games", headers: await auth() });
    expect(res.json()).toEqual({
      games: [
        { driver: "twinbee", plays: 2, bestScore: 5000, rank: 1, lastPlayedAt: "t2" },
        { driver: "raiden", plays: 1, bestScore: null, rank: null, lastPlayedAt: "t1" },
      ],
    });
  });

  it("serves a game's board and marks it as not verified", async () => {
    query.mockResolvedValueOnce({ rows: [game] }).mockResolvedValueOnce({
      rows: [{ user_id: "5", name: "alice", score: "5000", updated_at: "t" }],
    });
    const res = await app.inject({ url: "/api/games/raiden/scores" });
    expect(res.json()).toEqual({
      driver: "raiden",
      verified: false,
      entries: [{ rank: 1, name: "alice", score: 5000, achievedAt: "t" }],
    });
  });

  it("serves the best score of every game without signing in (T90)", async () => {
    query.mockResolvedValueOnce({
      rows: [{ driver: "raiden", name: "alice", score: "5000", updated_at: "t" }],
    });
    const res = await app.inject({ url: "/api/scores/best" });
    expect(res.json()).toEqual({
      verified: false,
      entries: [{ driver: "raiden", name: "alice", score: 5000, achievedAt: "t" }],
    });
  });
});
