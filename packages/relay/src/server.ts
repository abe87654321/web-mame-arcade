/**
 * WebSocket socket binding for the relay. Keeps all room logic in
 * {@link createRelay}; this file only moves frames and owns liveness.
 *
 * Transport note: docs/06 pins uWebSockets.js for scale-out. T22 uses `ws`
 * (pure JS, testable in CI); the swap lands with the T44 scale-out work.
 */
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import type { ServerMessage } from "@wma/protocol";
import { type JobQueue, createMemoryJobQueue } from "./job-queue.ts";
import { type LogStore, createLocalDiskLogStore } from "./log-store.ts";
import { createRelay, type ClosedLog, type RelayOut } from "./relay.ts";
import type { LivekitConfig } from "./livekit.ts";
import type { TokenVerifier } from "./token.ts";

export interface RelayServerOptions {
  verifier: TokenVerifier;
  /** Default 8787; 0 asks the OS for a free port. */
  port?: number;
  /** Default 127.0.0.1; deployments pass 0.0.0.0. */
  host?: string;
  /** WebSocket path; default `/ws`. */
  path?: string;
  /** Ping interval in ms; default 30s. */
  heartbeatMs?: number;
  /** Structured desync/resync log; defaults to JSON lines on stdout. */
  log?: (event: string, fields: Record<string, unknown>) => void;
  /** Where closed input logs are written (T30); default local disk. */
  logStore?: LogStore;
  /** Local-disk fallback directory; default `WMA_LOG_DIR` or `data/input-logs`. */
  logDir?: string;
  /** Verification job sink (T30); default in-memory (Redis is T33/T42). */
  jobQueue?: JobQueue;
  /** LiveKit issuer config (T41); A/V is unavailable when omitted. */
  livekit?: LivekitConfig;
  /** Largest snapshot accepted, in bytes (T71); default 32 MB. */
  maxSnapshotBytes?: number;
  /** Clock for match metadata timestamps (T34); injectable for tests. */
  now?: () => number;
  /** Version of this code, kept in every input log (T80). */
  version?: string;
}

export interface RelayServer {
  /** The bound port (useful when `port: 0`). */
  port: number;
  /** Resolves when all pending input-log writes/queues have settled (tests). */
  idle(): Promise<void>;
  close(): Promise<void>;
}

const DEFAULT_PATH = "/ws";
/**
 * A socket that misses one ping is closed, so a player whose network died is out
 * of the match after 5-10 s and the others play on (T57).
 */
const DEFAULT_HEARTBEAT_MS = 5_000;
/**
 * Hard cap on a single snapshot blob (T25); object storage is T30. A game whose
 * state is bigger cannot be kept in step at all, so this must stay above the
 * biggest one in the catalogue: twinbee, 18.9 MB (T71).
 */
const DEFAULT_MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024;
/** Recent snapshots kept per room so a superseded blob URL still resolves (T25). */
const MAX_SNAPSHOTS_PER_ROOM = 4;
/**
 * Per-socket outbound queue cap before fan-out frames are dropped (T31). A
 * spectator or peer that stops draining its socket must never grow the relay's
 * memory without bound: the input stream is best-effort redundancy for players
 * (they also get inputs P2P) and a spectator that falls this far behind is
 * better off resyncing than OOMing the relay.
 */
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

/**
 * Whether a socket's outbound queue is too deep to accept another fan-out frame
 * (T31). Exposed for testing; production uses the default cap.
 */
export function shouldDropFanout(
  bufferedAmount: number,
  max: number = MAX_BUFFERED_BYTES,
): boolean {
  return bufferedAmount > max;
}

export function createRelayServer(options: RelayServerOptions): Promise<RelayServer> {
  const path = options.path ?? DEFAULT_PATH;
  const maxSnapshotBytes = options.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES;
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const logger =
    options.log ??
    ((event: string, fields: Record<string, unknown>) =>
      console.log(JSON.stringify({ event, ...fields })));
  const logStore =
    options.logStore ??
    createLocalDiskLogStore({ dir: options.logDir ?? process.env.WMA_LOG_DIR ?? "data/input-logs" });
  const jobQueue = options.jobQueue ?? createMemoryJobQueue();
  // Input-log writes/queues are fire-and-forget from the (synchronous) dispatch
  // path; track them so tests and graceful shutdown can await (T30).
  const pending = new Set<Promise<void>>();
  function persistLog(closed: ClosedLog): void {
    const task: Promise<void> = (async () => {
      await logStore.put(closed.replayKey, closed.bytes);
      await jobQueue.enqueue({
        room: closed.room,
        replayKey: closed.replayKey,
        driver: closed.driver,
        coreHash: closed.coreHash,
        mameCommit: closed.mameCommit,
        romHash: closed.romHash,
        dips: closed.dips,
        mode: closed.mode,
        players: closed.players,
        startedAt: closed.startedAt,
        endedAt: closed.endedAt,
      });
    })()
      .catch((error: unknown) => {
        logger("input-log-error", {
          room: closed.room,
          replayKey: closed.replayKey,
          error: String(error),
        });
      })
      .finally(() => pending.delete(task));
    pending.add(task);
  }
  const relay = createRelay({
    verifier: options.verifier,
    log: logger,
    onLogClosed: persistLog,
    ...(options.livekit ? { livekit: options.livekit } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.version ? { version: options.version } : {}),
  });
  // Recent desync-recovery snapshots per room (T25), newest first. Keeping a
  // short history means a url handed out just before another desync still
  // resolves instead of 404ing mid-fetch. Unguessable id: only a peer that
  // received the blob URL via `state.snapshot` can fetch it; the host gate lives
  // on the WS message (RoomManager.snapshotForResync).
  const snapshots = new Map<string, { id: string; bytes: Buffer }[]>();

  /** Snapshots of a room nobody plays in any more are only a memory leak (T71). */
  function dropUnusedSnapshots(): void {
    const open = new Set(relay.rooms().map((room) => room.room));
    for (const room of snapshots.keys()) {
      if (!open.has(room)) snapshots.delete(room);
    }
  }

  /**
   * The request body, or null when it is over the cap. The rest of an oversized
   * body is read and thrown away: closing the connection instead would show the
   * browser a network error in place of our answer (T71).
   */
  function readBody(request: IncomingMessage): Promise<Buffer | null> {
    return new Promise((resolve, reject) => {
      let chunks: Buffer[] = [];
      let total = 0;
      request.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxSnapshotBytes) {
          chunks = [];
          resolve(null);
          return;
        }
        chunks.push(chunk);
      });
      request.on("end", () => resolve(Buffer.concat(chunks)));
      request.on("error", reject);
    });
  }

  async function handleSnapshotRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const { pathname } = new URL(request.url ?? "/", "http://localhost");
    const post = /^\/rooms\/([^/]+)\/snapshot$/.exec(pathname);
    const get = /^\/rooms\/([^/]+)\/snapshot\/([^/]+)$/.exec(pathname);
    // The relay is a different origin than the web app (and the app is served
    // COEP: require-corp), so the snapshot fetch is cross-origin: it needs CORS
    // and a cross-origin resource policy or the browser blocks it (T25).
    const cors = {
      "access-control-allow-origin": "*",
      "cross-origin-resource-policy": "cross-origin",
    };

    // The lobby page's list of open rooms (T59). It names players, so it needs
    // the same token as joining a room.
    if (pathname === "/rooms" && request.method === "OPTIONS") {
      response.writeHead(204, {
        ...cors,
        "access-control-allow-methods": "GET, OPTIONS",
        "access-control-allow-headers": "authorization",
        "access-control-max-age": "600",
      });
      response.end();
      return;
    }
    if (pathname === "/rooms" && request.method === "GET") {
      const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
      const headers = {
        ...cors,
        "cache-control": "no-store",
        "content-type": "application/json",
      };
      try {
        options.verifier.verify(token ?? "");
      } catch {
        response.writeHead(401, headers);
        response.end(JSON.stringify({ error: "invalid_token" }));
        return;
      }
      response.writeHead(200, headers);
      response.end(JSON.stringify({ rooms: relay.rooms() }));
      return;
    }

    if (request.method === "OPTIONS" && (post || get)) {
      response.writeHead(204, {
        ...cors,
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "content-type",
      });
      response.end();
      return;
    }

    if (request.method === "POST" && post) {
      const room = decodeURIComponent(post[1]!);
      const refuse = (status: number, error: string): void => {
        // Without its snapshots a match cannot be kept in step, so the relay's
        // log must say why (T71).
        logger("snapshot-rejected", { room, error, maxBytes: maxSnapshotBytes });
        response.writeHead(status, { ...cors, "content-type": "application/json" });
        response.end(JSON.stringify({ error, maxBytes: maxSnapshotBytes }));
      };
      let body: Buffer | null;
      try {
        body = await readBody(request);
      } catch {
        refuse(400, "upload_aborted");
        return;
      }
      if (body === null) {
        refuse(413, "snapshot_too_large");
        return;
      }
      if (body.length === 0) {
        refuse(400, "empty_snapshot");
        return;
      }
      const id = randomUUID();
      const history = snapshots.get(room) ?? [];
      history.unshift({ id, bytes: body });
      if (history.length > MAX_SNAPSHOTS_PER_ROOM) history.length = MAX_SNAPSHOTS_PER_ROOM;
      snapshots.set(room, history);
      // Honour a TLS-terminating proxy so the blob url is not mixed-content.
      const forwarded = request.headers["x-forwarded-proto"];
      const encrypted = (request.socket as { encrypted?: boolean }).encrypted === true;
      const scheme =
        typeof forwarded === "string" && forwarded.length > 0
          ? forwarded.split(",")[0]!.trim()
          : encrypted
            ? "https"
            : "http";
      const hostHeader = request.headers.host ?? "localhost";
      const url = `${scheme}://${hostHeader}/rooms/${encodeURIComponent(room)}/snapshot/${id}`;
      response.writeHead(200, { ...cors, "content-type": "application/json" });
      response.end(JSON.stringify({ url }));
      return;
    }

    if (request.method === "GET" && get) {
      const room = decodeURIComponent(get[1]!);
      const id = get[2]!;
      const stored = (snapshots.get(room) ?? []).find((entry) => entry.id === id);
      if (!stored) {
        response.writeHead(404, { ...cors, "content-type": "text/plain" });
        response.end("no snapshot");
        return;
      }
      response.writeHead(200, { ...cors, "content-type": "application/octet-stream" });
      response.end(stored.bytes);
      return;
    }

    response.writeHead(426, { "content-type": "text/plain" });
    response.end("upgrade required");
  }

  const httpServer = createServer((request, response) => {
    void handleSnapshotRequest(request, response);
  });
  const wss = new WebSocketServer({ noServer: true });
  const sockets = new Map<string, WebSocket>();
  const alive = new WeakMap<WebSocket, boolean>();

  function send(connectionId: string, message: ServerMessage): void {
    const socket = sockets.get(connectionId);
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(message));
    }
  }

  function dispatch(out: RelayOut[]): void {
    for (const entry of out) {
      const socket = sockets.get(entry.connectionId);
      if (!socket || socket.readyState !== WebSocket.OPEN) continue;
      // A member that is not draining its socket (a stalled viewer or a dead
      // peer) must not queue fan-out frames without bound (T31); drop them so
      // the relay's memory stays flat. JSON protocol messages are still sent.
      const backedUp = shouldDropFanout(socket.bufferedAmount);
      if (backedUp) {
        logger("relay-backpressure", {
          connectionId: entry.connectionId,
          buffered: socket.bufferedAmount,
        });
      }
      if ("message" in entry) {
        socket.send(JSON.stringify(entry.message));
        // A viewer.state reply may carry catch-up input frames to send next (T31).
        if (!backedUp) for (const frame of entry.frames ?? []) socket.send(frame);
      } else if (!backedUp) {
        socket.send(entry.binary);
      }
    }
  }

  wss.on("connection", (socket: WebSocket) => {
    const connectionId = randomUUID();
    sockets.set(connectionId, socket);
    alive.set(socket, true);

    socket.on("message", (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        // Binary frames are `input` packets (docs/contracts/input-packet.md).
        // T30 appends them to the match's input log; spectator fan-out is T31.
        const frame = Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.isBuffer(data)
            ? data
            : Buffer.from(data);
        dispatch(relay.input(connectionId, new Uint8Array(frame)));
        return;
      }
      let value: unknown;
      try {
        value = JSON.parse(data.toString());
      } catch {
        send(connectionId, { t: "error", code: "bad_message", message: "malformed JSON" });
        return;
      }
      dispatch(relay.handle(connectionId, value));
    });

    socket.on("close", () => {
      sockets.delete(connectionId);
      dispatch(relay.leave(connectionId));
      dropUnusedSnapshots();
    });

    socket.on("pong", () => alive.set(socket, true));
  });

  httpServer.on("upgrade", (request: IncomingMessage, socket: Socket, head: Buffer) => {
    const { pathname } = new URL(request.url ?? "/", "http://localhost");
    if (pathname !== path) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit("connection", ws, request);
    });
  });

  const heartbeat = setInterval(() => {
    for (const socket of sockets.values()) {
      if (alive.get(socket) === false) {
        socket.terminate();
        continue;
      }
      alive.set(socket, false);
      socket.ping();
    }
  }, heartbeatMs);
  heartbeat.unref();

  const port = options.port ?? 8787;
  return new Promise<RelayServer>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, options.host ?? "127.0.0.1", () => {
      const address = httpServer.address();
      const boundPort = typeof address === "object" && address !== null ? address.port : port;
      resolve({
        port: boundPort,
        idle: () => Promise.all([...pending]).then(() => undefined),
        close: () =>
          new Promise<void>((done) => {
            clearInterval(heartbeat);
            for (const socket of sockets.values()) {
              if (socket.readyState === WebSocket.OPEN) {
                socket.close(1001, "relay shutting down");
              } else {
                socket.terminate();
              }
            }
            const force = setTimeout(() => {
              for (const socket of sockets.values()) socket.terminate();
            }, 250);
            force.unref();
            wss.close(() =>
              httpServer.close(() => {
                clearTimeout(force);
                // Matches cut off by the shutdown are saved too (T81).
                void Promise.all([...pending]).then(() => done());
              }),
            );
          }),
      });
    });
  });
}
