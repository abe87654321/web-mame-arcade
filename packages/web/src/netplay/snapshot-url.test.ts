import { describe, expect, it } from "vitest";
import { httpBase, snapshotUrl } from "./snapshot-url";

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
