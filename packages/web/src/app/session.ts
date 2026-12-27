/**
 * Who is signed in (T59). The API's token is the whole session: it also opens
 * relay rooms, so nobody has to put a token in the address any more.
 *
 * Each window keeps its own account (`tab`, sessionStorage) and a new window
 * starts with the last one used (`shared`, localStorage). That way two windows
 * on one computer can be two different players.
 */

export interface Session {
  token: string;
  name: string;
  /** Expiry, unix seconds. */
  exp: number;
}

export interface SessionStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface SessionStore {
  /** The current session, or null when signed out or expired. */
  get(): Session | null;
  /** Start a session from an API token; false if the token is not usable. */
  signIn(token: string): boolean;
  signOut(): void;
  /** The token came with the page (`?token=`, dev), so it cannot be changed. */
  readonly fixed: boolean;
}

export interface SessionStoreOptions {
  tab?: SessionStorageLike;
  shared?: SessionStorageLike;
  fixedToken?: string;
  /** Clock in milliseconds. */
  now?: () => number;
}

const KEY = "wma.session";

/** Read a JWT's claims for display. The server is the one that verifies them. */
export function readToken(token: string): Session | null {
  try {
    const payload = token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(payload), (char) => char.charCodeAt(0));
    const claims = JSON.parse(new TextDecoder().decode(bytes)) as {
      sub?: unknown;
      name?: unknown;
      exp?: unknown;
    };
    if (typeof claims.sub !== "string" || typeof claims.exp !== "number") return null;
    const name = typeof claims.name === "string" ? claims.name : claims.sub;
    return { token, name, exp: claims.exp };
  } catch {
    return null;
  }
}

export function createSessionStore(options: SessionStoreOptions = {}): SessionStore {
  const { tab, shared, fixedToken } = options;
  const now = options.now ?? (() => Date.now());
  // Keeps the session when the browser blocks storage.
  let memory: string | null = tab?.getItem(KEY) ?? null;
  if (memory === null) {
    memory = shared?.getItem(KEY) ?? null;
    if (memory !== null) tab?.setItem(KEY, memory);
  }

  return {
    fixed: fixedToken !== undefined,
    get() {
      const token = fixedToken ?? memory;
      if (token === null) return null;
      const session = readToken(token);
      // A fixed token is used as it is; the relay says if it is not valid.
      if (!session) return fixedToken ? { token, name: "player", exp: Infinity } : null;
      return session.exp * 1000 > now() ? session : null;
    },
    signIn(token) {
      if (!readToken(token)) return false;
      memory = token;
      tab?.setItem(KEY, token);
      shared?.setItem(KEY, token);
      return true;
    },
    signOut() {
      if (memory !== null && shared?.getItem(KEY) === memory) shared.removeItem(KEY);
      memory = null;
      tab?.removeItem(KEY);
    },
  };
}
