/**
 * Where to reach the relay over HTTP (T25, T57). The relay hands out snapshot
 * URLs with the host name the *sender* used. When the sender runs on the relay's
 * own machine that is `localhost`, which every other machine resolves to itself.
 * So a receiver takes only the path and asks the relay it is connected to.
 */

import { gunzip, isGzip } from "../core/gzip";
import { postSnapshot } from "./snapshot-post";
import type { SnapshotRequest, SnapshotResponse } from "./snapshot-worker";

/** Derive the relay HTTP origin from its WebSocket URL (`ws(s)://`→`http(s)://`). */
export function httpBase(relayUrl: string): string {
  try {
    const url = new URL(relayUrl);
    url.protocol = url.protocol === "wss:" ? "https:" : "http:";
    url.pathname = url.pathname.replace(/\/ws$/, "");
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return relayUrl.replace(/^ws/, "http").replace(/\/ws$/, "");
  }
}

/** The address of a relay snapshot as this browser reaches it. */
export function snapshotUrl(relayUrl: string, blobUrl: string): string {
  const path = /\/rooms\/[^/]+\/snapshot\/[^/]+$/.exec(blobUrl)?.[0];
  return path ? httpBase(relayUrl) + path : blobUrl;
}

type Pending = { resolve: (blobUrl: string) => void; reject: (error: Error) => void };

let worker: Worker | null = null;
let lastId = 0;
const pending = new Map<number, Pending>();

function startWorker(): Worker {
  const started = new Worker(new URL("./snapshot-worker.ts", import.meta.url), { type: "module" });
  started.onmessage = ({ data }: MessageEvent<SnapshotResponse>) => {
    const request = pending.get(data.id);
    pending.delete(data.id);
    if ("error" in data) request?.reject(new Error(data.error));
    else request?.resolve(data.blobUrl);
  };
  started.onerror = () => {
    worker = null;
    started.terminate();
    for (const { reject } of pending.values()) reject(new Error("snapshot worker failed"));
    pending.clear();
  };
  return started;
}

/**
 * Hand a save state to the relay; returns the address others fetch it from.
 * Uploading Tank Force's 14.5 MB from the page itself froze the host for about
 * 0.6 s every five seconds, and everyone waiting for its inputs with it (T72).
 */
export function uploadRelaySnapshot(
  relayUrl: string,
  room: string,
  state: Uint8Array,
): Promise<string> {
  const url = `${httpBase(relayUrl)}/rooms/${encodeURIComponent(room)}/snapshot`;
  if (typeof Worker === "undefined") return postSnapshot(url, state);
  worker ??= startWorker();
  const id = ++lastId;
  const target = worker;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    // Copied, not transferred: a recovery loads the same state again afterwards.
    target.postMessage({ id, url, state } satisfies SnapshotRequest);
  });
}

/** Fetch a snapshot from the relay we are connected to. */
export async function fetchRelaySnapshot(
  relayUrl: string,
  blobUrl: string,
): Promise<Uint8Array> {
  const response = await fetch(snapshotUrl(relayUrl, blobUrl));
  if (!response.ok) throw new Error(`snapshot fetch failed: ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  return isGzip(bytes) ? gunzip(bytes) : bytes;
}
