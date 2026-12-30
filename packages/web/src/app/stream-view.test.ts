import { describe, expect, it, vi } from "vitest";
import type { StreamState } from "../netplay/stream";
import type { ViewNode } from "../ui/view";
import { buildStream } from "./stream-view";
import { translate } from "../i18n";

const t = translate("en");

function texts(node: ViewNode): string[] {
  return [...(node.text ? [node.text] : []), ...(node.children ?? []).flatMap(texts)];
}

const guest: StreamState = {
  role: "guest",
  status: "playing",
  players: [
    { slot: 0, name: "alice", self: false, host: true },
    { slot: 1, name: "bob", self: true, host: false },
  ],
  full: false,
  picture: "video",
  delay: { rttMs: 20.4, videoMs: null },
};

describe("buildStream", () => {
  it("shows a guest the players and its live delay", () => {
    const shown = texts(buildStream(guest, { onLeave: vi.fn(), onPicture: vi.fn(), t }));
    expect(shown).toContain("streaming");
    expect(shown).toContain("alice · host");
    expect(shown).toContain("bob · you");
    expect(shown).toContain("ping 20 ms · video —");
  });

  it("tells someone without a seat why they only watch", () => {
    const watcher = { ...guest, role: "watcher" as const, full: true };
    const shown = texts(buildStream(watcher, { onLeave: vi.fn(), onPicture: vi.fn(), t }));
    expect(shown).toContain("watching");
    expect(shown).toContain("Every seat is taken, so you are watching.");
  });

  it("tells a waiting host to share the link and keep the tab visible", () => {
    const shown = texts(
      buildStream(
        { ...guest, role: "host", status: "waiting-for-guests", picture: null, delay: null },
        { onLeave: vi.fn(), onPicture: vi.fn(), t },
      ),
    ).join("\n");
    expect(shown).toContain("share this page's link");
    expect(shown).toContain("Keep this tab visible");
    expect(shown).not.toContain("ping");
  });

  it("lets a guest switch the picture to PyroWave and back", () => {
    const onPicture = vi.fn();
    const find = (node: ViewNode): ViewNode | undefined =>
      node.className?.includes("picture")
        ? node
        : (node.children ?? []).map(find).find(Boolean);
    for (const picture of ["video", "pyrowave"] as const) {
      find(buildStream({ ...guest, picture }, { onLeave: vi.fn(), onPicture, t }))?.onClick?.();
    }
    expect(onPicture.mock.calls).toEqual([["pyrowave"], ["video"]]);
  });
});
