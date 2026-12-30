import type { GameEntry } from "../catalogue";
import type { ViewNode } from "../ui/view";
import type { BoardEntry, GameBest, LobbyRoom, MyGame } from "./arcade-client";
import { pixelArt } from "./pixel-art";
import { gameHref, lobbyHref, streamHref, streamWatchHref, watchHref } from "./router";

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
}

const link = (className: string, href: string, text: string): ViewNode => ({
  tag: "a",
  className,
  text,
  attrs: { href },
});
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
  options: { canSignOut: boolean; onSignOut: () => void },
): ViewNode {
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
          { tag: "span", text: "Web MAME Arcade" },
        ],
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
                        text: "Sign out",
                        onClick: options.onSignOut,
                      },
                    ]
                  : []),
              ],
            },
          ]),
    ],
  };
}

export function buildSignIn(form: SignInForm, options: SignInOptions): ViewNode {
  const register = form.mode === "register";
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
      heading(register ? "Create an account" : "Sign in"),
      note("You need an account to play online, watch, and keep your scores."),
      {
        tag: "form",
        onSubmit: options.onSubmit,
        children: [
          field(
            "Player name",
            form.name,
            { name: "username", autocomplete: "username", maxlength: "24" },
            options.onName,
          ),
          field(
            register ? "Password, at least 8 characters" : "Password",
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
            text: register ? "Create account" : "Sign in",
            disabled: form.busy,
            attrs: { type: "submit" },
          },
        ],
      },
      {
        tag: "button",
        className: "button quiet",
        text: register ? "I already have an account" : "Create an account",
        onClick: options.onMode,
      },
    ],
  };
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

export function buildGames(
  games: readonly GameEntry[],
  rooms: readonly LobbyRoom[],
): ViewNode {
  return {
    tag: "section",
    className: "games",
    children: [
      heading("Games"),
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
                  { tag: "span", className: "game-genre", text: game.genre ?? "Arcade" },
                  ...(open > 0
                    ? [
                        {
                          tag: "span",
                          className: "badge",
                          text: plural(open, "room open", "rooms open"),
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

function roomRow(room: LobbyRoom, title: string | null, role: LobbyRole | null): ViewNode {
  const actions: ViewNode[] = [];
  if (room.canJoin && role !== "watcher") {
    const href = room.stream
      ? streamHref(room.driver, room.id)
      : gameHref(room.driver, room.id);
    actions.push(link("button primary join", href, "Join"));
  }
  // A player who finds no free seat can still watch.
  if (room.canWatch && (role !== "player" || !room.canJoin)) {
    const href = (room.stream ? streamWatchHref : watchHref)(room.driver, room.id);
    actions.push(link("button watch", href, "Watch"));
  }
  const status = room.playing ? "Playing now" : room.stream ? "Stream play" : "Waiting to start";
  const details = [
    status,
    ...(!room.playing && !room.canJoin && !room.mine ? ["No free seat"] : []),
    ...(room.viewers > 0 ? [plural(room.viewers, "watcher", "watchers")] : []),
    ...(room.mine ? ["You are in this room in another window"] : []),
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

const RELAY_DOWN =
  "The game server is not answering, so online play is off. Start the relay, then wait a moment.";

/** Every open room, on the home page. */
export function buildAllRooms(
  rooms: readonly LobbyRoom[],
  state: RoomsState,
  games: readonly GameEntry[],
): ViewNode {
  return {
    tag: "section",
    className: "panel rooms",
    children: [
      heading("Open rooms"),
      state === "unreachable"
        ? note(RELAY_DOWN)
        : rooms.length === 0
          ? note(
              state === "loading"
                ? "Looking for rooms…"
                : "No rooms are open. Choose a game to open one.",
            )
          : {
              tag: "ul",
              className: "room-list",
              children: rooms.map((room) =>
                roomRow(
                  room,
                  games.find((game) => game.driver === room.driver)?.title ?? room.driver,
                  null,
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
}

export function buildGameLobby(state: GameLobbyState, options: GameLobbyOptions): ViewNode {
  const { game, role, signedIn, roomsState } = state;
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
    if (!signedIn) return note("Sign in to see who is playing.");
    if (roomsState === "unreachable") return note(RELAY_DOWN);
    if (roomsState === "loading") return note("Looking for rooms…");
    if (rooms.length === 0) return note(empty);
    return {
      tag: "ul",
      className: "room-list",
      children: rooms.map((room) => roomRow(room, null, role)),
    };
  };

  const playerChoices: ViewNode[] = [
    ...(game.netplayMode === "none"
      ? []
      : [
          choice(
            "Play online",
            "Open a room. It appears in this lobby, so others can join or watch.",
            {
              tag: "button",
              className: "button primary open-room",
              text: "Open a room",
              disabled: !online,
              onClick: options.onOpenRoom,
            },
          ),
        ]),
    choice(
      "Play alone",
      signedIn ? "Your best score is saved." : "Works without an account. Scores are not saved.",
      link("button play-alone", gameHref(game.driver), "Play alone"),
    ),
    ...(game.maxPlayers > 1
      ? [
          choice(
            "Stream play",
            "The game runs on your computer only. The others see your picture.",
            {
              tag: "button",
              className: "button open-stream",
              text: "Open a stream",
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
              link("back", "#/", "All games"),
              { tag: "h1", text: game.title },
              {
                tag: "p",
                text: [
                  game.genre ?? "Arcade",
                  game.maxPlayers > 1 ? `up to ${game.maxPlayers} players` : "1 player",
                ].join(" · "),
              },
            ],
          },
        ],
      },
      {
        tag: "div",
        className: "roles",
        attrs: { role: "group", "aria-label": "Your role" },
        children: [roleButton("player", "Player"), roleButton("watcher", "Watcher")],
      },
      ...(role === "player"
        ? [
            { tag: "ul", className: "panel choices", children: playerChoices },
            {
              tag: "section",
              className: "panel rooms",
              children: [
                heading("Open rooms"),
                list(open, "No room is open right now."),
              ],
            },
          ]
        : [
            {
              tag: "section",
              className: "panel rooms",
              children: [
                heading("Rooms you can watch"),
                game.maxPlayers < 2 && game.netplayMode === "none"
                  ? note("This game has no online matches, so there is nothing to watch.")
                  : list(
                      watchable,
                      "Nobody is playing right now. A room appears here as soon as someone opens one.",
                    ),
              ],
            },
          ]),
    ],
  };
}

const number = new Intl.NumberFormat("en-US");

/** "today", "yesterday" or a date, in the viewer's own time zone. */
export function dayText(iso: string, now: Date): string {
  const day = new Date(iso);
  const midnight = (date: Date) =>
    new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((midnight(now) - midnight(day)) / 86_400_000);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  return day.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

const UNREADABLE = "This game's score cannot be read yet.";

/** The signed-in player's own games and best scores. */
export function buildMyScores(
  mine: readonly MyGame[] | null,
  games: readonly GameEntry[],
  now: Date,
): ViewNode {
  return {
    tag: "section",
    className: "panel my-scores",
    children: [
      heading("Your scores"),
      mine === null
        ? note("The score server is not answering.")
        : mine.length === 0
          ? note("Games you play appear here with your best score.")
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
                        text: `Played ${plural(row.plays, "time", "times")}, last ${dayText(row.lastPlayedAt, now)}`,
                      },
                    ],
                  },
                  row.bestScore === null
                    ? { tag: "span", className: "no-score", text: "Score not readable yet" }
                    : {
                        tag: "div",
                        className: "score",
                        children: [
                          { tag: "strong", text: number.format(row.bestScore) },
                          { tag: "span", text: `Rank ${row.rank ?? 1}` },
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
): ViewNode {
  return {
    tag: "section",
    className: "panel best-scores",
    children: [
      heading("Best scores"),
      ...(bests === null
        ? [note("The score server is not answering.")]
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
                    { tag: "span", className: "name", text: best?.name ?? "No score yet" },
                    ...(best ? [{ tag: "strong", text: number.format(best.score) }] : []),
                  ],
                };
              }),
            } satisfies ViewNode,
            note("As the players' browsers reported them. Not verified."),
          ]),
    ],
  };
}

/** One game's scoreboard. */
export function buildBoard(
  board: readonly BoardEntry[] | null,
  myName: string | null,
  mine: MyGame | undefined,
): ViewNode {
  return {
    tag: "section",
    className: "panel board",
    children: [
      heading("Scoreboard"),
      ...(board === null
        ? [note("The score server is not answering.")]
        : board.length === 0
          ? [note(mine && mine.bestScore === null ? UNREADABLE : "No scores yet.")]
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
              note("Best score of each player, as their browser reported it. Not verified."),
            ]),
    ],
  };
}
