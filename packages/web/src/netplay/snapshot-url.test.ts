import { afterEach, describe, expect, it, vi } from "vitest";
import { gunzip } from "../core/gzip";
import {
  fetchRelaySnapshot,
  httpBase,
  snapshotUrl,
  uploadRelaySnapshot,
} from "./snapshot-url";

describe("snapshot addresses", () => {
  it("derives the relay HTTP origin", () => {
    expect(httpBase("ws://192.168.1.5:8787/ws")).toBe("http://192.168.1.5:8787");
    expect(httpBase("wss://play.example/relay/ws")).toBe("https://play.example/relay");
  });

  it("asks our own relay, whatever host name the sender used (T57)", () => {
    expect(
      snapshotUrl("ws://192.168.1.5:8787/ws", "http://localhost:8787/rooms/r%201/snapshot/a1"),
    ).toBe("http://192.168.1.5:8787/rooms/r%201/snapshot/a1");
  });

  it("leaves other addresses alone", () => {
    expect(snapshotUrl("ws://a/ws", "https://cdn.example/x")).toBe("https://cdn.example/x");
  });
});

describe("uploadRelaySnapshot (T71)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("posts the state packed and returns its address", async () => {
    let sent = new Uint8Array();
    const fetch = vi.fn(async (_url: string, init: { body: Uint8Array<ArrayBuffer> }) => {
      sent = init.body;
      return Response.json({ url: "http://relay/x" });
    });
    vi.stubGlobal("fetch", fetch);
    const state = new Uint8Array(100_000).fill(7);
    expect(await uploadRelaySnapshot("ws://relay:8787/ws", "a b", state)).toBe("http://relay/x");
    expect(fetch.mock.calls[0]![0]).toBe("http://relay:8787/rooms/a%20b/snapshot");
    expect(sent.length).toBeLessThan(1000);
    expect(await gunzip(sent)).toEqual(state);

    // What the others fetch is the state again; a plain one is left as it is.
    vi.stubGlobal("fetch", async () => new Response(sent));
    expect(await fetchRelaySnapshot("ws://relay:8787/ws", "http://relay/x")).toEqual(state);
    vi.stubGlobal("fetch", async () => new Response(new Uint8Array([1, 2])));
    expect(await fetchRelaySnapshot("ws://relay:8787/ws", "http://relay/x")).toEqual(
      new Uint8Array([1, 2]),
    );
  });

  it("leaves the work to a worker where there is one (T72)", async () => {
    const posted: { id: number; state: Uint8Array }[] = [];
    let reply: (data: unknown) => void = () => {};
    vi.stubGlobal(
      "Worker",
      class {
        set onmessage(listener: (event: { data: unknown }) => void) {
          reply = (data) => listener({ data });
        }
        postMessage(message: { id: number; state: Uint8Array }): void {
          posted.push(message);
        }
      },
    );
    const state = new Uint8Array([1, 2]);
    const first = uploadRelaySnapshot("ws://relay:8787/ws", "r", state);
    const second = uploadRelaySnapshot("ws://relay:8787/ws", "r", state);
    expect(posted.map((message) => message.state)).toEqual([state, state]);
    reply({ id: posted[1]!.id, error: "refused" });
    reply({ id: posted[0]!.id, blobUrl: "http://relay/x" });
    await expect(second).rejects.toThrow("refused");
    expect(await first).toBe("http://relay/x");
  });

  it("fails with the relay's reason when it is refused", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json({ error: "snapshot_too_large" }, { status: 413 }),
    );
    await expect(
      uploadRelaySnapshot("ws://relay:8787/ws", "r", new Uint8Array(3)),
    ).rejects.toThrow(/413 .*snapshot_too_large.*\d+ bytes/);
  });
});
