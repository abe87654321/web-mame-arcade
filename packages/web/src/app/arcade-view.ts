import type { GameEntry } from "../catalogue";
import type { ViewNode } from "../ui/view";
import type { BoardEntry, GameBest, LobbyRoom, MyGame } from "./arcade-client";
import { pixelArt } from "./pixel-art";
import { gameHref, lobbyHref, streamHref, streamWatchHref, watchHref } from "./router";
import {
  gameGenre,
  gameName,
  intlLocale,
  LOCALE_LABELS,
  SWITCH_LOCALES,
  type Locale,
  type Translate,
} from "../i18n";

/**
 * The lobby page's views (T59): plain `ViewNode` trees, like the other views, so
 * they are tested without a browser. `arcade-page.ts` owns the state.
 */

export type LobbyRole = "player" | "watcher";

/** Why the list of open rooms may be missing. */
export type RoomsState = "ok" | "loading" | "unreachable";

export interface SignInForm {
  mode: "sign-in" | "register";
  name: string;
  password: string;
  busy: boolean;
  error: string | null;
}

export interface SignInOptions {
  onMode: () => void;
  onName: (value: string) => void;
  onPassword: (value: string) => void;
  onSubmit: () => void;
  /** Bound to the page's locale. */
  t: Translate;
}

const link = (className: string, href: string, text: string): ViewNode => ({
  tag: "a",
  className,
  text,
  attrs: { href },
});
/**
 * The catalogue's entries, renamed in the page's language (the catalogue itself
 * stays English, the single source of truth). Names and genres the locale does
 * not have keep the catalogue's English value.
 */
export function localizedGames(games: readonly GameEntry[], locale: Locale): GameEntry[] {
  return games.map((game) => ({
    ...game,
    title: gameName(game.driver, locale, game.title),
    ...(game.genre ? { genre: gameGenre(game.driver, locale, game.genre) } : {}),
  }));
}

const heading = (text: string): ViewNode => ({ tag: "h2", text });
const note = (text: string): ViewNode => ({ tag: "p", className: "note", text });

/**
 * The game's face: a picture of the real game, taken from its ROM (T68). Those
 * are the makers' artwork, so like the ROMs they are only on the arcade's own
 * computer and not in the repo. The drawn one lies underneath and shows when
 * there is none: a missing background is see-through, a missing `img` is not.
 */
function screen(game: GameEntry, size: string): ViewNode {
  return {
    tag: "span",
    className: `screen-art ${size} ${game.screen ?? "horizontal"}`,
    children: [
      { tag: "img", attrs: { src: pixelArt(game.art), alt: "" } },
      {
        tag: "span",
        className: "face",
        attrs: { style: `background-image: url("/static/faces/${game.driver}.png")` },
      },
    ],
  };
}

export function buildTopbar(
  name: string | null,
  options: {
    canSignOut: boolean;
    onSignOut: () => void;
    t: Translate;
    /** The page's active locale, for the switcher's selected option. */
    locale: Locale;
    /** Pick another language; the page repainted and `<html lang/dir>` flip. */
    onLocale: (code: Locale) => void;
  },
): ViewNode {
  const { t } = options;
  return {
    tag: "header",
    className: "topbar",
    children: [
      {
        tag: "a",
        className: "brand",
        attrs: { href: "#/" },
        children: [
          { tag: "img", attrs: { src: "/logo-mark.svg", alt: "" } },
          { tag: "span", text: t("app.title") },
        ],
      },
      {
        tag: "div",
        className: "topbar-right",
        children: [
          {
            tag: "select",
            className: "lang-select",
            attrs: { "aria-label": t("lang.label") },
            onInput: (value) => {
              if ((SWITCH_LOCALES as readonly string[]).includes(value)) {
                options.onLocale(value as Locale);
              }
            },
            children: SWITCH_LOCALES.map((code): ViewNode => ({
              tag: "option",
              attrs: {
                value: code,
                ...(code === options.locale ? { selected: "" } : {}),
              },
              text: LOCALE_LABELS[code],
            })),
          },
          ...(name === null
            ? []
            : [
                {
                  tag: "div",
                  className: "account",
                  children: [
                    { tag: "span", className: "account-name", text: name },
                    ...(options.canSignOut
                      ? [
                          {
                            tag: "button",
                            className: "button quiet",
                            text: t("topbar.signOut"),
                            onClick: options.onSignOut,
                          },
                        ]
                      : []),
                  ],
                },
              ]),
        ],
      },
    ],
  };
}

export function buildSignIn(form: SignInForm, options: SignInOptions): ViewNode {
  const register = form.mode === "register";
  const { t } = options;
  const field = (
    label: string,
    value: string,
    attrs: Record<string, string>,
    onInput: (value: string) => void,
  ): ViewNode => ({
    tag: "label",
    className: "field",
    children: [
      { tag: "span", text: label },
      { tag: "input", attrs: { required: "", ...attrs }, value, onInput },
    ],
  });
  return {
    tag: "section",
    className: "panel sign-in",
    children: [
      heading(register ? t("signin.createAccount") : t("signin.signIn")),
      note(t("signin.note")),
      {
        tag: "form",
        onSubmit: options.onSubmit,
        children: [
          field(
            t("signin.playerName"),
            form.name,
            { name: "username", autocomplete: "username", maxlength: "24" },
            options.onName,
          ),
          field(
            register ? t("signin.passwordLong") : t("signin.password"),
            form.password,
            {
              type: "password",
              name: "password",
              minlength: "8",
              autocomplete: register ? "new-password" : "current-password",
            },
            options.onPassword,
          ),
          ...(form.error
            ? [{ tag: "p", className: "error", text: form.error, attrs: { role: "alert" } }]
            : []),
          {
            tag: "button",
            className: "button primary",
            text: register ? t("signin.createButton") : t("signin.signInButton"),
            disabled: form.busy,
            attrs: { type: "submit" },
          },
        ],
      },
      {
        tag: "button",
        className: "button quiet",
        text: register ? t("signin.switchRegister") : t("signin.switchSignin"),
        onClick: options.onMode,
      },
    ],
  };
}

export function buildGames(
  games: readonly GameEntry[],
  rooms: readonly LobbyRoom[],
  t: Translate,
): ViewNode {
  return {
    tag: "section",
    className: "games",
    children: [
      heading(t("games.heading")),
      {
        tag: "ul",
        className: "game-grid",
        children: games.map((game): ViewNode => {
          const open = rooms.filter((room) => room.driver === game.driver).length;
          return {
            tag: "li",
            children: [
              {
                tag: "a",
                className: "game-card",
                attrs: { href: lobbyHref(game.driver) },
                children: [
                  screen(game, "small"),
                  { tag: "span", className: "game-title", text: game.title },
                  { tag: "span", className: "game-genre", text: game.genre ?? t("games.genreDefault") },
                  ...(open > 0
                    ? [
                        {
                          tag: "span",
                          className: "badge",
                          text: t(open === 1 ? "games.roomOpen" : "games.roomsOpen", { count: open }),
                        },
                      ]
                    : []),
                ],
              },
            ],
          };
        }),
      },
    ],
  };
}

function roomRow(
  room: LobbyRoom,
  title: string | null,
  role: LobbyRole | null,
  t: Translate,
): ViewNode {
  const actions: ViewNode[] = [];
  if (room.canJoin && role !== "watcher") {
    const href = room.stream
      ? streamHref(room.driver, room.id)
      : gameHref(room.driver, room.id);
    actions.push(link("button primary join", href, t("rooms.join")));
  }
  // A player who finds no free seat can still watch.
  if (room.canWatch && (role !== "player" || !room.canJoin)) {
    const href = (room.stream ? streamWatchHref : watchHref)(room.driver, room.id);
    actions.push(link("button watch", href, t("rooms.watch")));
  }
  const status = t(
    room.playing ? "rooms.playingNow" : room.stream ? "rooms.streamPlay" : "rooms.waiting",
  );
  const details = [
    status,
    ...(!room.playing && !room.canJoin && !room.mine ? [t("rooms.noFreeSeat")] : []),
    ...(room.viewers > 0
      ? [t(room.viewers === 1 ? "rooms.watcher" : "rooms.watchers", { count: room.viewers })]
      : []),
    ...(room.mine ? [t("rooms.mine")] : []),
  ].join(" · ");
  return {
    tag: "li",
    className: "room",
    children: [
      {
        tag: "div",
        className: "room-text",
        children: [
          {
            tag: "strong",
            text: title ? `${title}: ${room.players.join(", ")}` : room.players.join(", "),
          },
          { tag: "span", className: room.playing ? "lamp on" : "lamp", text: details },
        ],
      },
      { tag: "div", className: "room-actions", children: actions },
    ],
  };
}

/** Every open room, on the home page. */
export function buildAllRooms(
  rooms: readonly LobbyRoom[],
  state: RoomsState,
  games: readonly GameEntry[],
  t: Translate,
): ViewNode {
  return {
    tag: "section",
    className: "panel rooms",
    children: [
      heading(t("rooms.heading")),
      state === "unreachable"
        ? note(t("rooms.relayDown"))
        : rooms.length === 0
          ? note(state === "loading" ? t("rooms.loading") : t("rooms.none"))
          : {
              tag: "ul",
              className: "room-list",
              children: rooms.map((room) =>
                roomRow(
                  room,
                  games.find((game) => game.driver === room.driver)?.title ?? room.driver,
                  null,
                  t,
                ),
              ),
            },
    ],
  };
}

function choice(
  title: string,
  text: string,
  action: ViewNode,
): ViewNode {
  return {
    tag: "li",
    className: "choice",
    children: [
      {
        tag: "div",
        className: "choice-text",
        children: [{ tag: "strong", text: title }, { tag: "span", text }],
      },
      action,
    ],
  };
}

export interface GameLobbyState {
  game: GameEntry;
  role: LobbyRole;
  signedIn: boolean;
  roomsState: RoomsState;
  /** This game's rooms only. */
  rooms: readonly LobbyRoom[];
}

export interface GameLobbyOptions {
  onRole: (role: LobbyRole) => void;
  onOpenRoom: () => void;
  onOpenStream: () => void;
  /** Bound to the page's locale. */
  t: Translate;
}

export function buildGameLobby(state: GameLobbyState, options: GameLobbyOptions): ViewNode {
  const { game, role, signedIn, roomsState } = state;
  const { t } = options;
  const online = signedIn && roomsState !== "unreachable";
  const roleButton = (value: LobbyRole, text: string): ViewNode => ({
    tag: "button",
    className: role === value ? "role selected" : "role",
    text,
    attrs: { "aria-pressed": String(role === value) },
    onClick: () => options.onRole(value),
  });
  const open = state.rooms.filter((room) => room.canJoin || room.canWatch);
  const watchable = state.rooms.filter((room) => room.canWatch);

  const list = (rooms: readonly LobbyRoom[], empty: string): ViewNode => {
    if (!signedIn) return note(t("gameLobby.signInToSee"));
    if (roomsState === "unreachable") return note(t("rooms.relayDown"));
    if (roomsState === "loading") return note(t("rooms.loading"));
    if (rooms.length === 0) return note(empty);
    return {
      tag: "ul",
      className: "room-list",
      children: rooms.map((room) => roomRow(room, null, role, t)),
    };
  };

  const playerChoices: ViewNode[] = [
    ...(game.netplayMode === "none"
      ? []
      : [
          choice(
            t("gameLobby.playOnline"),
            t("gameLobby.playOnlineDesc"),
            {
              tag: "button",
              className: "button primary open-room",
              text: t("gameLobby.openRoom"),
              disabled: !online,
              onClick: options.onOpenRoom,
            },
          ),
        ]),
    choice(
      t("gameLobby.playAlone"),
      signedIn ? t("gameLobby.playAloneSignedIn") : t("gameLobby.playAloneGuest"),
      link("button play-alone", gameHref(game.driver), t("gameLobby.playAlone")),
    ),
    ...(game.maxPlayers > 1
      ? [
          choice(
            t("gameLobby.streamPlay"),
            t("gameLobby.streamPlayDesc"),
            {
              tag: "button",
              className: "button open-stream",
              text: t("gameLobby.openStream"),
              disabled: !online,
              onClick: options.onOpenStream,
            },
          ),
        ]
      : []),
  ];

  return {
    tag: "div",
    className: "game-lobby",
    children: [
      {
        tag: "div",
        className: "game-head",
        children: [
          screen(game, "large"),
          {
            tag: "div",
            children: [
              link("back", "#/", t("gameLobby.allGames")),
              { tag: "h1", text: game.title },
              {
                tag: "p",
                text: [
                  game.genre ?? t("games.genreDefault"),
                  game.maxPlayers > 1
                    ? t("gameLobby.upToPlayers", { count: game.maxPlayers })
                    : t("gameLobby.onePlayer"),
                ].join(" · "),
              },
            ],
          },
        ],
      },
      {
        tag: "div",
        className: "roles",
        attrs: { role: "group", "aria-label": t("gameLobby.roleLabel") },
        children: [
          roleButton("player", t("gameLobby.rolePlayer")),
          roleButton("watcher", t("gameLobby.roleWatcher")),
        ],
      },
      ...(role === "player"
        ? [
            { tag: "ul", className: "panel choices", children: playerChoices },
            {
              tag: "section",
              className: "panel rooms",
              children: [
                heading(t("rooms.heading")),
                list(open, t("gameLobby.roomsNone")),
              ],
            },
          ]
        : [
            {
              tag: "section",
              className: "panel rooms",
              children: [
                heading(t("gameLobby.watchHeading")),
                game.maxPlayers < 2 && game.netplayMode === "none"
                  ? note(t("gameLobby.noOnline"))
                  : list(watchable, t("gameLobby.watchNone")),
              ],
            },
          ]),
    ],
  };
}

/** "today", "yesterday" or a date, in the viewer's own time zone. */
export function dayText(iso: string, now: Date, t: Translate, locale: Locale): string {
  const day = new Date(iso);
  const midnight = (date: Date) =>
    new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((midnight(now) - midnight(day)) / 86_400_000);
  if (days <= 0) return t("date.today");
  if (days === 1) return t("date.yesterday");
  return day.toLocaleDateString(intlLocale(locale), {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

/** The signed-in player's own games and best scores. */
export function buildMyScores(
  mine: readonly MyGame[] | null,
  games: readonly GameEntry[],
  now: Date,
  t: Translate,
  locale: Locale,
): ViewNode {
  const number = new Intl.NumberFormat(intlLocale(locale));
  return {
    tag: "section",
    className: "panel my-scores",
    children: [
      heading(t("myScores.heading")),
      mine === null
        ? note(t("myScores.unreachable"))
        : mine.length === 0
          ? note(t("myScores.empty"))
          : {
              tag: "ul",
              className: "score-list",
              children: mine.map((row): ViewNode => ({
                tag: "li",
                children: [
                  {
                    tag: "div",
                    children: [
                      link(
                        "score-game",
                        lobbyHref(row.driver),
                        games.find((game) => game.driver === row.driver)?.title ?? row.driver,
                      ),
                      {
                        tag: "span",
                        text: t(row.plays === 1 ? "myScores.playedOnce" : "myScores.playedTimes", {
                          count: row.plays,
                          day: dayText(row.lastPlayedAt, now, t, locale),
                        }),
                      },
                    ],
                  },
                  row.bestScore === null
                    ? { tag: "span", className: "no-score", text: t("myScores.noScore") }
                    : {
                        tag: "div",
                        className: "score",
                        children: [
                          { tag: "strong", text: number.format(row.bestScore) },
                          { tag: "span", text: t("myScores.rank", { rank: row.rank ?? 1 }) },
                        ],
                      },
                ],
              })),
            },
    ],
  };
}

/** Who holds the best score of each game, on the home page (T90). */
export function buildBestScores(
  bests: readonly GameBest[] | null,
  games: readonly GameEntry[],
  myName: string | null,
  t: Translate,
  locale: Locale,
): ViewNode {
  const number = new Intl.NumberFormat(intlLocale(locale));
  return {
    tag: "section",
    className: "panel best-scores",
    children: [
      heading(t("best.heading")),
      ...(bests === null
        ? [note(t("best.unreachable"))]
        : [
            {
              tag: "ul",
              className: "best-list",
              children: games.map((game): ViewNode => {
                const best = bests.find((entry) => entry.driver === game.driver);
                return {
                  tag: "li",
                  className: best && best.name === myName ? "me" : "",
                  children: [
                    link("score-game", lobbyHref(game.driver), game.title),
                    { tag: "span", className: "name", text: best?.name ?? t("best.none") },
                    ...(best ? [{ tag: "strong", text: number.format(best.score) }] : []),
                  ],
                };
              }),
            } satisfies ViewNode,
            note(t("best.note")),
          ]),
    ],
  };
}

/** One game's scoreboard. */
export function buildBoard(
  board: readonly BoardEntry[] | null,
  myName: string | null,
  mine: MyGame | undefined,
  t: Translate,
  locale: Locale,
): ViewNode {
  const number = new Intl.NumberFormat(intlLocale(locale));
  return {
    tag: "section",
    className: "panel board",
    children: [
      heading(t("board.heading")),
      ...(board === null
        ? [note(t("board.unreachable"))]
        : board.length === 0
          ? [note(mine && mine.bestScore === null ? t("board.unreadable") : t("board.none"))]
          : [
              {
                tag: "ol",
                className: "board-list",
                children: board.map((entry) => ({
                  tag: "li",
                  className: entry.name === myName ? "me" : "",
                  children: [
                    { tag: "span", className: "rank", text: String(entry.rank) },
                    { tag: "span", className: "name", text: entry.name },
                    { tag: "strong", text: number.format(entry.score) },
                  ],
                })),
              } satisfies ViewNode,
              note(t("board.note")),
            ]),
    ],
  };
}
