/**
 * Where to reach the relay over HTTP (T25, T57). The relay hands out snapshot
 * URLs with the host name the *sender* used. When the sender runs on the relay's
 * own machine that is `localhost`, which every other machine resolves to itself.
 * So a receiver takes only the path and asks the relay it is connected to.
 */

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

/** Hand a save state to the relay; returns the address others fetch it from. */
export async function uploadRelaySnapshot(
  relayUrl: string,
  room: string,
  state: Uint8Array,
): Promise<string> {
  const response = await fetch(
    `${httpBase(relayUrl)}/rooms/${encodeURIComponent(room)}/snapshot`,
    { method: "POST", body: state as unknown as BodyInit },
  );
  if (!response.ok) {
    throw new Error(
      `snapshot upload failed: ${response.status} ${await response.text()} (${state.length} bytes)`,
    );
  }
  return ((await response.json()) as { url: string }).url;
}

/** Fetch a snapshot from the relay we are connected to. */
export async function fetchRelaySnapshot(
  relayUrl: string,
  blobUrl: string,
): Promise<Uint8Array> {
  const response = await fetch(snapshotUrl(relayUrl, blobUrl));
  if (!response.ok) throw new Error(`snapshot fetch failed: ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}
