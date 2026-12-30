/**
 * PostgreSQL operations for the API (T34). Schema: docs/contracts/db-schema.sql.
 * Everything takes a {@link PgPool} so routes are unit-tested without a live
 * database (the T33 verifier uses the same pattern).
 */
import type { PgPool } from "./pg.ts";

export interface UserRow {
  id: bigint;
  name: string;
  passwordHash: string;
  country: string | null;
}

export interface GameRow {
  id: number;
  driver: string;
  title: string;
  coreVersion: string;
  supportsSave: boolean;
  netplayMode: string;
  maxPlayers: number;
  romLicensed: boolean;
}

export interface NewGame {
  driver: string;
  title: string;
  coreVersion: string;
  supportsSave: boolean;
  netplayMode: string;
  maxPlayers: number;
  romLicensed: boolean;
}

export interface BoardEntry {
  score: bigint;
  userId: bigint;
  userName: string;
  matchId: bigint;
  replayKey: string | null;
  achievedAt: string;
}

export interface MatchRow {
  id: bigint;
  gameId: number;
  driver: string;
  mode: string;
  coreVersion: string;
  mameCommit: string;
  romHash: string;
  dips: Record<string, unknown>;
  startedAt: string;
  endedAt: string | null;
  replayKey: string | null;
  status: string;
}

export interface MatchPlayerRow {
  slot: number;
  userId: bigint;
  name: string;
}

export interface MatchScoreRow {
  userId: bigint;
  score: bigint;
  verifiedAt: string;
}

/** Insert a user; relies on the UNIQUE(name) constraint to reject duplicates. */
export async function createUser(
  pool: PgPool,
  name: string,
  passwordHash: string,
): Promise<UserRow> {
  const { rows } = await pool.query(
    `INSERT INTO users (name, password_hash) VALUES ($1, $2)
     RETURNING id, name, password_hash, country`,
    [name, passwordHash],
  );
  return mapUser(rows[0] as RawUser);
}

export async function findUserByName(
  pool: PgPool,
  name: string,
): Promise<UserRow | null> {
  const { rows } = await pool.query(
    `SELECT id, name, password_hash, country FROM users WHERE name = $1`,
    [name],
  );
  return rows.length === 0 ? null : mapUser(rows[0] as RawUser);
}

/** All catalogue games, in driver order. */
export async function listGames(pool: PgPool): Promise<GameRow[]> {
  const { rows } = await pool.query(
    `SELECT id, driver, title, core_version, supports_save, netplay_mode,
            max_players, rom_licensed
       FROM games ORDER BY driver`,
  );
  return (rows as RawGame[]).map(mapGame);
}

export async function findGameByDriver(
  pool: PgPool,
  driver: string,
): Promise<GameRow | null> {
  const { rows } = await pool.query(
    `SELECT id, driver, title, core_version, supports_save, netplay_mode,
            max_players, rom_licensed
       FROM games WHERE driver = $1`,
    [driver],
  );
  return rows.length === 0 ? null : mapGame(rows[0] as RawGame);
}

/** Insert or update a catalogue game by driver (seed + verifier fallback). */
export async function upsertGame(pool: PgPool, game: NewGame): Promise<void> {
  await pool.query(
    `INSERT INTO games
       (driver, title, core_version, supports_save, netplay_mode, max_players, rom_licensed)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (driver) DO UPDATE SET
       title = EXCLUDED.title,
       core_version = EXCLUDED.core_version,
       supports_save = EXCLUDED.supports_save,
       netplay_mode = EXCLUDED.netplay_mode,
       max_players = EXCLUDED.max_players,
       rom_licensed = EXCLUDED.rom_licensed`,
    [
      game.driver,
      game.title,
      game.coreVersion,
      game.supportsSave,
      game.netplayMode,
      game.maxPlayers,
      game.romLicensed,
    ],
  );
}

/**
 * Best verified score per user for a board, best first. `since` is an ISO
 * timestamp or null for all-time. The best row is chosen in SQL (`DISTINCT ON`)
 * so a `LIMIT` cannot truncate a user out of the board before deduplication.
 */
export async function listBoard(
  pool: PgPool,
  gameId: number,
  since: string | null,
  limit = 100,
): Promise<BoardEntry[]> {
  const { rows } = await pool.query(
    `SELECT best.score, best.user_id, best.user_name, best.match_id,
            best.replay_key, best.verified_at
       FROM (
         SELECT DISTINCT ON (s.user_id)
                s.score, s.user_id, u.name AS user_name, s.match_id,
                m.replay_key, s.verified_at
           FROM scores s
           JOIN users u ON u.id = s.user_id
           JOIN matches m ON m.id = s.match_id
          WHERE s.game_id = $1
            AND ($2::timestamptz IS NULL OR s.verified_at >= $2)
          ORDER BY s.user_id, s.score DESC, s.verified_at ASC
       ) best
      ORDER BY best.score DESC, best.verified_at ASC
      LIMIT $3`,
    [gameId, since, limit],
  );
  return (rows as RawBoard[]).map((row) => ({
    score: BigInt(row.score),
    userId: BigInt(row.user_id),
    userName: row.user_name,
    matchId: BigInt(row.match_id),
    replayKey: row.replay_key,
    achievedAt: row.verified_at,
  }));
}

export interface MatchDetail {
  match: MatchRow;
  players: MatchPlayerRow[];
  scores: MatchScoreRow[];
}

export async function getMatch(
  pool: PgPool,
  matchId: bigint,
): Promise<MatchDetail | null> {
  const { rows } = await pool.query(
    `SELECT m.id, m.game_id, g.driver, m.mode, m.core_version, m.mame_commit,
            m.rom_hash, m.dip_settings, m.started_at, m.ended_at, m.replay_key, m.status
       FROM matches m JOIN games g ON g.id = m.game_id
      WHERE m.id = $1`,
    [matchId],
  );
  if (rows.length === 0) return null;
  const match = mapMatch(rows[0] as RawMatch);

  const [{ rows: playerRows }, { rows: scoreRows }] = await Promise.all([
    pool.query(
      `SELECT mp.slot, mp.user_id, u.name
         FROM match_players mp JOIN users u ON u.id = mp.user_id
        WHERE mp.match_id = $1 ORDER BY mp.slot`,
      [matchId],
    ),
    pool.query(
      `SELECT user_id, score, verified_at FROM scores WHERE match_id = $1`,
      [matchId],
    ),
  ]);

  return {
    match,
    players: (playerRows as { slot: number; user_id: string; name: string }[]).map(
      (row) => ({ slot: row.slot, userId: BigInt(row.user_id), name: row.name }),
    ),
    scores: (scoreRows as { user_id: string; score: string; verified_at: string }[]).map(
      (row) => ({
        userId: BigInt(row.user_id),
        score: BigInt(row.score),
        verifiedAt: row.verified_at,
      }),
    ),
  };
}

export type PlayMode = "solo" | "online" | "stream";

export interface PlayReport {
  /** Chosen by the browser, so repeated reports of one session are one row. */
  id: string;
  userId: bigint;
  gameId: number;
  mode: PlayMode;
  /** Unverified; null when the game's score cannot be read. */
  score: number | null;
}

/** Create or update one play session (T59). Its best score only ever rises. */
export async function recordPlay(pool: PgPool, play: PlayReport): Promise<void> {
  await pool.query(
    `INSERT INTO plays (id, user_id, game_id, mode, score)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (id) DO UPDATE SET
       score = GREATEST(plays.score, EXCLUDED.score),
       updated_at = now()
     WHERE plays.user_id = EXCLUDED.user_id AND plays.game_id = EXCLUDED.game_id`,
    [play.id, play.userId, play.gameId, play.mode, play.score],
  );
}

export interface PlayedGame {
  driver: string;
  plays: number;
  bestScore: bigint | null;
  /** Place on the game's board, 1 = best; null without a score. */
  rank: number | null;
  lastPlayedAt: string;
}

/** Every game a user has played, the latest first (T59). */
export async function listPlayedGames(
  pool: PgPool,
  userId: bigint,
): Promise<PlayedGame[]> {
  const { rows } = await pool.query(
    `SELECT g.driver, mine.plays, mine.best, mine.last_played,
            CASE WHEN mine.best IS NULL THEN NULL ELSE (
              SELECT count(DISTINCT p.user_id) + 1 FROM plays p
               WHERE p.game_id = mine.game_id AND p.score > mine.best
            ) END AS rank
       FROM (
         SELECT game_id, count(*) AS plays, max(score) AS best,
                max(updated_at) AS last_played
           FROM plays WHERE user_id = $1 GROUP BY game_id
       ) mine
       JOIN games g ON g.id = mine.game_id
      ORDER BY mine.last_played DESC`,
    [userId],
  );
  return (rows as RawPlayedGame[]).map((row) => ({
    driver: row.driver,
    plays: Number(row.plays),
    bestScore: row.best === null ? null : BigInt(row.best),
    rank: row.rank === null ? null : Number(row.rank),
    lastPlayedAt: row.last_played,
  }));
}

export interface PlayBoardEntry {
  userId: bigint;
  name: string;
  score: bigint;
  achievedAt: string;
}

/** Best unverified score per user for one game, best first (T59). */
export async function listPlayBoard(
  pool: PgPool,
  gameId: number,
  limit = 10,
): Promise<PlayBoardEntry[]> {
  const { rows } = await pool.query(
    `SELECT best.user_id, u.name, best.score, best.updated_at
       FROM (
         SELECT DISTINCT ON (user_id) user_id, score, updated_at
           FROM plays WHERE game_id = $1 AND score IS NOT NULL
          ORDER BY user_id, score DESC, updated_at ASC
       ) best
       JOIN users u ON u.id = best.user_id
      ORDER BY best.score DESC, best.updated_at ASC
      LIMIT $2`,
    [gameId, limit],
  );
  return (rows as RawPlayBoard[]).map((row) => ({
    userId: BigInt(row.user_id),
    name: row.name,
    score: BigInt(row.score),
    achievedAt: row.updated_at,
  }));
}

export interface GameBest {
  driver: string;
  name: string;
  score: bigint;
  achievedAt: string;
}

/** Best unverified score of each game and who holds it; games without one are left out (T90). */
export async function listGameBests(pool: PgPool): Promise<GameBest[]> {
  // The same order as `listPlayBoard`, so both name the same player on a tie.
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (g.driver) g.driver, u.name, p.score, p.updated_at
       FROM plays p
       JOIN games g ON g.id = p.game_id
       JOIN users u ON u.id = p.user_id
      WHERE p.score IS NOT NULL
      ORDER BY g.driver, p.score DESC, p.updated_at ASC`,
  );
  return (rows as (Omit<RawPlayBoard, "user_id"> & { driver: string })[]).map((row) => ({
    driver: row.driver,
    name: row.name,
    score: BigInt(row.score),
    achievedAt: row.updated_at,
  }));
}

interface RawPlayedGame {
  driver: string;
  plays: string;
  best: string | null;
  rank: string | null;
  last_played: string;
}
interface RawPlayBoard {
  user_id: string;
  name: string;
  score: string;
  updated_at: string;
}
interface RawUser {
  id: string;
  name: string;
  password_hash: string;
  country: string | null;
}
interface RawGame {
  id: number;
  driver: string;
  title: string;
  core_version: string;
  supports_save: boolean;
  netplay_mode: string;
  max_players: number;
  rom_licensed: boolean;
}
interface RawBoard {
  score: string;
  user_id: string;
  user_name: string;
  match_id: string;
  replay_key: string | null;
  verified_at: string;
}
interface RawMatch {
  id: string;
  game_id: number;
  driver: string;
  mode: string;
  core_version: string;
  mame_commit: string;
  rom_hash: string;
  dip_settings: Record<string, unknown>;
  started_at: string;
  ended_at: string | null;
  replay_key: string | null;
  status: string;
}

function mapUser(row: RawUser): UserRow {
  return {
    id: BigInt(row.id),
    name: row.name,
    passwordHash: row.password_hash,
    country: row.country,
  };
}
function mapGame(row: RawGame): GameRow {
  return {
    id: row.id,
    driver: row.driver,
    title: row.title,
    coreVersion: row.core_version,
    supportsSave: row.supports_save,
    netplayMode: row.netplay_mode,
    maxPlayers: row.max_players,
    romLicensed: row.rom_licensed,
  };
}
function mapMatch(row: RawMatch): MatchRow {
  return {
    id: BigInt(row.id),
    gameId: row.game_id,
    driver: row.driver,
    mode: row.mode,
    coreVersion: row.core_version,
    mameCommit: row.mame_commit,
    romHash: row.rom_hash,
    dips: row.dip_settings,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    replayKey: row.replay_key,
    status: row.status,
  };
}
