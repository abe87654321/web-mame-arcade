import { describe, expect, it, vi } from "vitest";
import type { GameEntry } from "../catalogue";
import type { ViewNode } from "../ui/view";
import type { LobbyRoom } from "./arcade-client";
import {
  buildBestScores,
  buildBoard,
  buildGameLobby,
  buildGames,
  buildMyScores,
  buildTopbar,
  dayText,
  localizedGames,
  type GameLobbyState,
} from "./arcade-view";
import { gameName, translate, type Locale } from "../i18n";

/** English throughout: these tests pin the base dictionary's wording. */
const t = translate("en");
const locale: Locale = "en";

const game = {
  driver: "raiden",
  title: "Raiden",
  netplayMode: "rollback",
  maxPlayers: 2,
  screen: "vertical",
} as GameEntry;
const room: LobbyRoom = {
  id: "raiden-1",
  driver: "raiden",
  stream: false,
  playing: false,
  players: ["alice"],
  viewers: 0,
  canJoin: true,
  canWatch: true,
  mine: false,
};

function all(node: ViewNode, className: string): ViewNode[] {
  return [
    ...(node.className?.split(" ").includes(className) ? [node] : []),
    ...(node.children ?? []).flatMap((child) => all(child, className)),
  ];
}
const text = (node: ViewNode): string =>
  [node.text ?? "", ...(node.children ?? []).map(text)].join(" ");

const lobby = (over: Partial<GameLobbyState> = {}) =>
  buildGameLobby(
    { game, role: "player", signedIn: true, roomsState: "ok", rooms: [room], ...over },
    { onRole: vi.fn(), onOpenRoom: vi.fn(), onOpenStream: vi.fn(), t },
  );

describe("lobby views (T59)", () => {
  it("links every game to its page and counts its open rooms", () => {
    const tree = buildGames([game, { ...game, driver: "raiden2", title: "Raiden II" }], [room], t);
    const cards = all(tree, "game-card");
    expect(cards.map((card) => card.attrs?.href)).toEqual(["#/lobby/raiden", "#/lobby/raiden2"]);
    expect(all(cards[0]!, "badge")[0]?.text).toBe("1 room open");
    expect(all(cards[1]!, "badge")).toHaveLength(0);
  });

  it("shows the real game's picture over the drawn one (T68)", () => {
    for (const tree of [buildGames([game], [], t), lobby()]) {
      const [drawn, face] = all(tree, "screen-art")[0]!.children!;
      expect(drawn?.attrs?.src).toMatch(/^data:/);
      expect(face?.attrs?.style).toContain('url("/static/faces/raiden.png")');
    }
  });

  it("gives a player rooms to join and a watcher rooms to watch", () => {
    expect(all(lobby(), "join")[0]?.attrs?.href).toBe("#/game/raiden/room/raiden-1");
    expect(all(lobby(), "watch")).toHaveLength(0);
    const watcher = lobby({ role: "watcher" });
    expect(all(watcher, "watch")[0]?.attrs?.href).toBe("#/game/raiden/room/raiden-1/watch");
    expect(all(watcher, "join")).toHaveLength(0);
    expect(all(watcher, "open-room")).toHaveLength(0);
  });

  it("lets a player watch a room that has no free seat (T61)", () => {
    const full = { ...room, stream: true, canJoin: false, players: ["alice", "bob"] };
    const tree = lobby({ rooms: [full] });
    expect(all(tree, "join")).toHaveLength(0);
    expect(all(tree, "watch")[0]?.attrs?.href).toBe(
      "#/game/raiden/room/raiden-1/stream/watch",
    );
    expect(text(tree)).toContain("No free seat");
  });

  it("keeps solo play open but online play closed while signed out", () => {
    const tree = lobby({ signedIn: false });
    expect(all(tree, "open-room")[0]?.disabled).toBe(true);
    expect(all(tree, "play-alone")[0]?.attrs?.href).toBe("#/game/raiden");
    expect(text(tree)).toContain("Sign in to see who is playing");
  });

  it("offers no online match for a game without one, but still a stream", () => {
    const tree = lobby({ game: { ...game, netplayMode: "none" }, rooms: [] });
    expect(all(tree, "open-room")).toHaveLength(0);
    expect(all(tree, "open-stream")).toHaveLength(1);
  });

  it("shows best scores, and says when a game's score cannot be read", () => {
    const now = new Date(2026, 11, 27, 12);
    const row = { driver: "raiden", plays: 1, rank: 1, lastPlayedAt: now.toISOString() };
    const seen = (bestScore: number | null) =>
      text(buildMyScores([{ ...row, bestScore }], [game], now, t, locale));
    expect(seen(12500)).toContain("12,500");
    expect(seen(12500)).toContain("Played 1 time, last today");
    expect(seen(null)).toContain("Score not readable yet");
    expect(text(buildBoard([], "alice", { ...row, bestScore: null }, t, locale))).toContain(
      "cannot be read",
    );
  });

  it("marks my own line and calls the board not verified", () => {
    const tree = buildBoard(
      [{ rank: 1, name: "alice", score: 5 }],
      "alice",
      undefined,
      t,
      locale,
    );
    expect(all(tree, "me")).toHaveLength(1);
    expect(text(tree)).toContain("Not verified");
  });

  it("lists every game with who holds its best score, and marks mine (T90)", () => {
    const other = { ...game, driver: "twinbee", title: "TwinBee" };
    const tree = buildBestScores(
      [{ driver: "raiden", name: "alice", score: 12500 }],
      [game, other],
      "alice",
      t,
      locale,
    );
    expect(text(tree)).toMatch(/alice.*12,500/s);
    expect(text(tree)).toMatch(/TwinBee.*No score yet/s);
    expect(all(tree, "me")).toHaveLength(1);
    expect(text(buildBestScores(null, [game], null, t, locale))).toContain("not answering");
  });

  it("counts days by the calendar, not by 24 hours", () => {
    const now = new Date(2026, 11, 27, 0, 30);
    expect(dayText(new Date(2026, 11, 26, 23, 50).toISOString(), now, t, locale)).toBe(
      "yesterday",
    );
  });
});

describe("Chinese (zh) game names and the language switcher", () => {
  it("renames games the locale knows and keeps unknown ones in English", () => {
    const bee = { ...game, driver: "twinbee", title: "TwinBee", genre: "Vertical shooter" };
    const unknown = { ...game, driver: "mystery", title: "Mystery", genre: "Arena shooter" };
    const [zhBee, zhUnknown] = localizedGames([bee, unknown], "zh");
    expect(zhBee!.title).toBe("兵蜂");
    expect(zhBee!.genre).toBe("纵版射击");
    expect(zhUnknown!.title).toBe("Mystery");
    expect(zhUnknown!.genre).toBe("Arena shooter");
  });

  it("shows a renamed game's card in Chinese", () => {
    const bee = { ...game, driver: "twinbee", title: "TwinBee", genre: "Vertical shooter" };
    const tree = buildGames([localizedGames([bee], "zh")[0]!], [], translate("zh"));
    expect(text(tree)).toContain("兵蜂");
    expect(text(tree)).toContain("纵版射击");
  });

  it("offers every language in the topbar dropdown, 中文 first, English last", () => {
    const onLocale = vi.fn();
    const tree = buildTopbar(null, {
      canSignOut: false,
      onSignOut: vi.fn(),
      t: translate("zh"),
      locale: "zh",
      onLocale,
    });
    const select = all(tree, "lang-select")[0];
    const options = select?.children ?? [];
    expect(options.map((option) => option.text)).toEqual([
      "中文",
      "日本語",
      "Deutsch",
      "Français",
      "Español",
      "العربية",
      "English",
    ]);
    // The active locale's option is the selected one.
    expect(options[0]?.attrs?.selected).toBe("");
    expect(options[1]?.attrs?.selected).toBeUndefined();
    // Changing the selection reports the picked locale.
    select?.onInput?.("ja");
    expect(onLocale).toHaveBeenCalledWith("ja");
    // A value the select can't produce is ignored.
    onLocale.mockClear();
    select?.onInput?.("not-a-locale");
    expect(onLocale).not.toHaveBeenCalled();
  });
});

describe("Japanese (ja) game names and Arabic (ar) labels", () => {
  it("uses the Japanese original for TwinBee and keeps gridlee in English", () => {
    expect(gameName("twinbee", "ja", "TwinBee")).toBe("兵蜂");
    expect(gameName("gridlee", "ja", "Gridlee")).toBe("Gridlee");
  });

  it("renders the game grid's labels in Arabic", () => {
    const tree = buildGames([game], [], translate("ar"));
    expect(text(tree)).toContain("الألعاب");
  });
});
