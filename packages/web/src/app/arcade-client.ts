import { streamRoomName } from "@wma/protocol";
import type { GameEntry } from "../catalogue";

/**
 * What the lobby page asks the servers (T59): accounts and scores from the API,
 * open rooms from the relay.
 */

export type PlayMode = "solo" | "online" | "stream";

export interface PlayReport {
  id: string;
  driver: string;
  mode: PlayMode;
  score: number | null;
}

export interface MyGame {
  driver: string;
  plays: number;
  /** Null when the game's score cannot be read. */
  bestScore: number | null;
  rank: number | null;
  lastPlayedAt: string;
}

export interface BoardEntry {
  rank: number;
  name: string;
  score: number;
}

/** The best score of one game, and who holds it. */
export interface GameBest {
  driver: string;
  name: string;
  score: number;
}

/** A room as the relay's `GET /rooms` lists it (docs/contracts/ws-messages.md). */
export interface RelayRoom {
  room: string;
  driver: string | null;
  status: "waiting" | "playing" | "ended";
  players: { slot: number; name: string }[];
  viewers: number;
}

export interface ArcadeClient {
  signIn(name: string, password: string): Promise<string>;
  register(name: string, password: string): Promise<string>;
  myGames(token: string): Promise<MyGame[]>;
  board(driver: string): Promise<BoardEntry[]>;
  /** One entry per game that has a score. */
  bests(): Promise<GameBest[]>;
  savePlay(token: string, play: PlayReport): Promise<void>;
  rooms(token: string): Promise<RelayRoom[]>;
}

/** `code` is the server's error code, or `unreachable` when nothing answered. */
export class ArcadeError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "ArcadeError";
  }
}

export function createArcadeClient(options: {
  /** Relay HTTP address, or undefined when there is none. */
  relayHttpUrl: string | undefined;
  fetch?: typeof fetch;
}): ArcadeClient {
  const fetchImpl = options.fetch ?? ((...args) => fetch(...args));

  async function call<T>(url: string, init: RequestInit = {}): Promise<T> {
    const response = await fetchImpl(url, init).catch(() => {
      throw new ArcadeError("unreachable");
    });
    if (response.status === 204) return undefined as T;
    const body = (await response.json().catch(() => null)) as
      | (T & { error?: string })
      | null;
    // No JSON means a proxy or web server answered in place of the service.
    if (body === null) throw new ArcadeError("unreachable");
    if (!response.ok) {
      throw new ArcadeError(
        response.status >= 500 ? "unreachable" : (body.error ?? `http_${response.status}`),
      );
    }
    return body;
  }

  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const json = { "content-type": "application/json" };
  const credentials = async (path: string, name: string, password: string) =>
    (
      await call<{ token: string }>(path, {
        method: "POST",
        headers: json,
        body: JSON.stringify({ name, password }),
      })
    ).token;

  return {
    signIn: (name, password) => credentials("/api/auth/login", name, password),
    register: (name, password) => credentials("/api/auth/register", name, password),
    myGames: async (token) =>
      (await call<{ games: MyGame[] }>("/api/me/games", { headers: bearer(token) })).games,
    board: async (driver) =>
      (
        await call<{ entries: BoardEntry[] }>(
          `/api/games/${encodeURIComponent(driver)}/scores`,
        )
      ).entries,
    bests: async () => (await call<{ entries: GameBest[] }>("/api/scores/best")).entries,
    savePlay: (token, { id, ...play }) =>
      call<void>(`/api/plays/${id}`, {
        method: "PUT",
        headers: { ...bearer(token), ...json },
        body: JSON.stringify(play),
        // The last report goes out while the page is closing.
        keepalive: true,
      }),
    rooms: async (token) => {
      if (!options.relayHttpUrl) throw new ArcadeError("unreachable");
      const { rooms } = await call<{ rooms: RelayRoom[] }>(`${options.relayHttpUrl}/rooms`, {
        headers: bearer(token),
      });
      return rooms;
    },
  };
}

/** A room somebody can join or watch from the lobby. */
export interface LobbyRoom {
  id: string;
  driver: string;
  stream: boolean;
  playing: boolean;
  players: string[];
  viewers: number;
  /** A seat is free. */
  canJoin: boolean;
  canWatch: boolean;
  /** This account already sits in the room, in another window. */
  mine: boolean;
}

/**
 * Sort out the relay's rooms per game. Room ids made by the lobby start with the
 * driver, which tells the game before the host has loaded it (and for stream
 * play, which never announces one).
 */
export function lobbyRooms(
  rooms: readonly RelayRoom[],
  games: readonly GameEntry[],
  myName: string | null,
): LobbyRoom[] {
  return rooms.flatMap((room): LobbyRoom[] => {
    const streamName = streamRoomName(room.room);
    const id = streamName ?? room.room;
    const game = games.find(({ driver }) =>
      room.driver === null ? id.startsWith(`${driver}-`) : driver === room.driver,
    );
    if (!game || room.status === "ended") return [];
    // A room has more seats than a two-player game: someone who came by link can
    // sit in one the game does not use, which leaves a playable one free.
    const seated = room.players.filter((player) => player.slot < game.maxPlayers);
    const mine = room.players.some((player) => player.name === myName);
    return [
      {
        id,
        driver: game.driver,
        stream: streamName !== null,
        // The relay does not know when a stream starts.
        playing: room.status === "playing",
        players: room.players.map((player) => player.name),
        viewers: room.viewers,
        canJoin: !mine && room.status === "waiting" && seated.length < game.maxPlayers,
        canWatch: !mine,
        mine,
      },
    ];
  });
}

function randomHex(length: number): string {
  // `crypto.randomUUID` is missing on plain http from another computer.
  const bytes = crypto.getRandomValues(new Uint8Array(Math.ceil(length / 2)));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, length);
}

export function newRoomId(driver: string): string {
  return `${driver}-${randomHex(8)}`;
}

export function newPlayId(): string {
  return [8, 4, 4, 4, 12].map(randomHex).join("-");
}
