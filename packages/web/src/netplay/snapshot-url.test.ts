import { afterEach, describe, expect, it, vi } from "vitest";
import { httpBase, snapshotUrl, uploadRelaySnapshot } from "./snapshot-url";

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

  it("posts the state and returns its address", async () => {
    const fetch = vi.fn(async () => Response.json({ url: "http://relay/x" }));
    vi.stubGlobal("fetch", fetch);
    const state = new Uint8Array([1, 2]);
    expect(await uploadRelaySnapshot("ws://relay:8787/ws", "a b", state)).toBe("http://relay/x");
    expect(fetch).toHaveBeenCalledWith("http://relay:8787/rooms/a%20b/snapshot", {
      method: "POST",
      body: state,
    });
  });

  it("fails with the relay's reason when it is refused", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json({ error: "snapshot_too_large" }, { status: 413 }),
    );
    await expect(
      uploadRelaySnapshot("ws://relay:8787/ws", "r", new Uint8Array(3)),
    ).rejects.toThrow(/413 .*snapshot_too_large.*3 bytes/);
  });
});
