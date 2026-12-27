import type { GameEntry } from "../catalogue";
import type { ViewNode } from "../ui/view";

/**
 * Catalogue list view (T13). Returns a plain tree; the app renders it and maps
 * `onSelect` to navigation (`gameHref`). Keeping it DOM-free means the list can
 * be unit-tested without a browser.
 */

export interface ListViewOptions {
  onSelect: (driver: string) => void;
  /** When set, games that support netplay also get a "Play online" button. */
  onPlayOnline?: (driver: string) => void;
  /**
   * When set, every multiplayer game gets a "Stream online" button (T56). It
   * does not depend on `netplayMode`: only the host runs the game.
   */
  onStreamOnline?: (driver: string) => void;
}

function describe(game: GameEntry): string {
  const players = game.maxPlayers === 1 ? "1 player" : `up to ${game.maxPlayers} players`;
  return `${game.driver} · ${game.netplayMode} · ${players}`;
}

export function buildList(
  games: readonly GameEntry[],
  options: ListViewOptions,
): ViewNode {
  return {
    tag: "div",
    className: "catalogue",
    children: [
      { tag: "h1", text: "Games" },
      ...games.map(
        (game): ViewNode => ({
          tag: "section",
          className: "game",
          children: [
            { tag: "h2", text: game.title },
            { tag: "p", className: "meta", text: describe(game) },
            {
              tag: "button",
              className: "play",
              text: "Play",
              onClick: () => options.onSelect(game.driver),
            },
            ...(options.onPlayOnline && game.netplayMode !== "none"
              ? [
                  {
                    tag: "button",
                    className: "play-online",
                    text: "Play online",
                    onClick: () => options.onPlayOnline?.(game.driver),
                  } satisfies ViewNode,
                ]
              : []),
            ...(options.onStreamOnline && game.maxPlayers > 1
              ? [
                  {
                    tag: "button",
                    className: "play-online",
                    text: "Stream online",
                    onClick: () => options.onStreamOnline?.(game.driver),
                  } satisfies ViewNode,
                ]
              : []),
          ],
        }),
      ),
    ],
  };
}
