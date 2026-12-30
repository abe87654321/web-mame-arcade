import type { GameEntry } from "../catalogue";
import { renderTree, type UiDocument, type UiElement, type ViewNode } from "../ui/view";
import {
  ArcadeError,
  lobbyRooms,
  newRoomId,
  type ArcadeClient,
  type BoardEntry,
  type GameBest,
  type MyGame,
  type RelayRoom,
} from "./arcade-client";
import {
  buildAllRooms,
  buildBestScores,
  buildBoard,
  buildGameLobby,
  buildGames,
  buildMyScores,
  buildSignIn,
  buildTopbar,
  localizedGames,
  type LobbyRole,
  type RoomsState,
  type SignInForm,
} from "./arcade-view";
import { gameHref, streamHref } from "./router";
import type { SessionStore } from "./session";
import { translate, type LocaleKey, type Translate } from "../i18n";
import type { LocaleManager } from "../i18n/store";

/**
 * The lobby page (T59): the home page with every game, and one page per game.
 * It keeps the state, asks the servers and paints the views; it never touches a
 * core.
 */

export interface ArcadeEnv {
  session: SessionStore;
  client: ArcadeClient;
  /** Run `task` every `ms` while the page is visible; returns a stop function. */
  every: (ms: number, task: () => void) => () => void;
}

export interface ArcadePageDeps extends ArcadeEnv {
  doc: UiDocument;
  root: UiElement;
  games: readonly GameEntry[];
  /** Show this game's page; null shows the home page. */
  game: GameEntry | null;
  /** Shown above everything, e.g. why a room link did not open. */
  notice?: string;
  navigate: (href: string) => void;
  /** Called after signing in or out. */
  onSession?: () => void;
  newRoomId?: (driver: string) => string;
  now?: () => Date;
  /** The page's locale; the views read their strings from it. */
  locale: LocaleManager;
}

export interface ArcadePage {
  destroy(): void;
}

const ROOMS_EVERY_MS = 3000;
/** A game just left may still be sending its last score. */
const SCORES_EVERY_MS = 5000;

const SIGN_IN_ERRORS: Record<string, LocaleKey> = {
  invalid_login: "error.invalidLogin",
  invalid_credentials: "error.invalidCredentials",
  name_taken: "error.nameTaken",
  unreachable: "error.unreachable",
};

/** The role chosen last, so it stays while someone moves between games. */
let lastRole: LobbyRole = "player";

export function createArcadePage(deps: ArcadePageDeps): ArcadePage {
  const { doc, games, game, session, client } = deps;
  const now = deps.now ?? (() => new Date());
  const openId = deps.newRoomId ?? newRoomId;
  let closed = false;
  let relayRooms: RelayRoom[] = [];
  let roomsState: RoomsState = "loading";
  let mine: MyGame[] | null | undefined;
  let board: BoardEntry[] | null | undefined;
  let bests: GameBest[] | null | undefined;
  const form: SignInForm = {
    mode: "sign-in",
    name: "",
    password: "",
    busy: false,
    error: null,
  };

  const element = (tag: string, className: string, parent: UiElement): UiElement => {
    const el = doc.createElement(tag);
    el.className = className;
    parent.append(el);
    return el;
  };
  const page = element("div", "arcade", deps.root);
  const top = element("div", "arcade-top", page);
  if (deps.notice) element("p", "notice", page).textContent = deps.notice;
  const layout = element("main", "arcade-layout", page);
  const main = element("div", "arcade-main", layout);
  const side = element("div", "arcade-side", layout);
  const roomsHost = game ? null : element("div", "slot", main);
  const mainHost = element("div", "slot", main);
  const accountHost = element("div", "slot", side);
  const bestsHost = game ? null : element("div", "slot", side);
  const boardHost = element("div", "slot", side);

  /**
   * Paint only what changed, so a refresh never takes the focus or a half-made
   * click away. Two trees are the same when their text and attributes are, so
   * anything a handler depends on has to be in one of those (rooms use `href`).
   */
  const painted = new Map<UiElement, string>();
  const paint = (host: UiElement, tree: ViewNode | null): void => {
    const key = JSON.stringify(tree);
    if (painted.get(host) === key) return;
    painted.set(host, key);
    host.textContent = "";
    if (tree) host.append(renderTree(doc, tree));
  };

  const render = (): void => {
    const locale = deps.locale.get();
    const t = translate(locale);
    const user = session.get();
    // The page's names for the catalogue, in the page's language.
    const named = localizedGames(games, locale);
    const pageGame = game ? localizedGames([game], locale)[0]! : null;
    const rooms = lobbyRooms(relayRooms, named, user?.name ?? null);
    paint(
      top,
      buildTopbar(user?.name ?? null, {
        canSignOut: !session.fixed,
        onSignOut: () => {
          session.signOut();
          sessionChanged();
        },
        t,
        locale,
        onLocale: (code) => deps.locale.set(code),
      }),
    );
    if (pageGame) {
      paint(
        mainHost,
        buildGameLobby(
          {
            game: pageGame,
            role: lastRole,
            signedIn: user !== null,
            roomsState,
            rooms: rooms.filter((room) => room.driver === pageGame.driver),
          },
          {
            onRole: (role) => {
              lastRole = role;
              render();
            },
            onOpenRoom: () => deps.navigate(gameHref(pageGame.driver, openId(pageGame.driver))),
            onOpenStream: () => deps.navigate(streamHref(pageGame.driver, openId(pageGame.driver))),
            t,
          },
        ),
      );
      if (board !== undefined) {
        paint(
          boardHost,
          buildBoard(
            board,
            user?.name ?? null,
            mine?.find((row) => row.driver === pageGame.driver),
            t,
            locale,
          ),
        );
      }
    } else {
      if (roomsHost) {
        paint(roomsHost, user ? buildAllRooms(rooms, roomsState, named, t) : null);
      }
      paint(mainHost, buildGames(named, rooms, t));
      if (bestsHost && bests !== undefined) {
        paint(bestsHost, buildBestScores(bests, named, user?.name ?? null, t, locale));
      }
      if (user && mine !== undefined)
        paint(boardHost, buildMyScores(mine, named, now(), t, locale));
      else paint(boardHost, null);
    }
    paint(accountHost, user ? null : signInTree(t));
  };

  const signInTree = (t: Translate): ViewNode =>
    buildSignIn(form, {
      onMode: () => {
        form.mode = form.mode === "register" ? "sign-in" : "register";
        form.error = null;
        render();
      },
      onName: (value) => {
        form.name = value;
      },
      onPassword: (value) => {
        form.password = value;
      },
      onSubmit: () => void submit(),
      t,
    });

  async function submit(): Promise<void> {
    if (form.busy) return;
    form.busy = true;
    form.error = null;
    render();
    try {
      const token = await (form.mode === "register"
        ? client.register(form.name, form.password)
        : client.signIn(form.name, form.password));
      if (closed) return;
      if (!session.signIn(token)) throw new ArcadeError("unreachable");
      form.password = "";
      form.busy = false;
      sessionChanged();
    } catch (error) {
      if (closed) return;
      form.busy = false;
      const code = error instanceof ArcadeError ? error.code : "unreachable";
      form.error = translate(deps.locale.get())(SIGN_IN_ERRORS[code] ?? "error.unreachable");
      render();
    }
  }

  function sessionChanged(): void {
    relayRooms = [];
    roomsState = "loading";
    mine = undefined;
    render();
    refreshRooms();
    refreshScores();
    deps.onSession?.();
  }

  /** The server no longer accepts this token: ask to sign in again. */
  function expire(token: string): void {
    if (session.fixed || session.get()?.token !== token) return;
    session.signOut();
    form.error = translate(deps.locale.get())("error.signInAgain");
    sessionChanged();
  }

  let asking = false;
  function refreshRooms(): void {
    const user = session.get();
    if (!user || asking) return;
    asking = true;
    client
      .rooms(user.token)
      .then(
        (rooms) => {
          relayRooms = rooms;
          roomsState = "ok";
        },
        (error: unknown) => {
          relayRooms = [];
          roomsState = "unreachable";
          if (error instanceof ArcadeError && error.code === "invalid_token") {
            asking = false;
            if (!closed) expire(user.token);
          }
        },
      )
      .finally(() => {
        asking = false;
        if (!closed) render();
      });
  }

  function refreshScores(): void {
    const user = session.get();
    if (user) {
      client.myGames(user.token).then(
        (rows) => {
          if (closed || session.get()?.token !== user.token) return;
          mine = rows;
          render();
        },
        (error: unknown) => {
          if (closed || session.get()?.token !== user.token) return;
          mine = null;
          const code = error instanceof ArcadeError ? error.code : "";
          if (code === "invalid_token" || code === "unknown_user") expire(user.token);
          render();
        },
      );
    }
    if (game) {
      client.board(game.driver).then(
        (rows) => {
          board = rows;
          if (!closed) render();
        },
        (error: unknown) => {
          // A game the API was not seeded with simply has no scores yet.
          board = error instanceof ArcadeError && error.code === "unknown_game" ? [] : null;
          if (!closed) render();
        },
      );
    } else {
      client.bests().then(
        (rows) => {
          bests = rows;
          if (!closed) render();
        },
        () => {
          bests = null;
          if (!closed) render();
        },
      );
    }
  }

  render();
  refreshRooms();
  refreshScores();
  const stops = [
    deps.every(ROOMS_EVERY_MS, refreshRooms),
    deps.every(SCORES_EVERY_MS, refreshScores),
    deps.locale.onChange(render),
  ];

  return {
    destroy() {
      closed = true;
      for (const stop of stops) stop();
    },
  };
}
