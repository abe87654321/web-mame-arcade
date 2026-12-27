import { describe, expect, it } from "vitest";
import { createSessionStore, readToken, type SessionStorageLike } from "./session";
import { signedToken } from "./test-session";

function storage(): SessionStorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
}

describe("session store (T59)", () => {
  it("reads names outside ASCII and rejects anything that is not a token", () => {
    expect(readToken(signedToken("阿贝"))?.name).toBe("阿贝");
    expect(readToken("nonsense")).toBeNull();
  });

  it("lets two windows be two players, and a new window start as the last one", () => {
    const shared = storage();
    const [tabA, tabB] = [storage(), storage()];
    const a = createSessionStore({ tab: tabA, shared });
    a.signIn(signedToken("alice"));
    const b = createSessionStore({ tab: tabB, shared });
    expect(b.get()?.name).toBe("alice");
    b.signOut();
    b.signIn(signedToken("bob"));
    expect(a.get()?.name).toBe("alice");
    // Reloading either window keeps its own player.
    expect(createSessionStore({ tab: tabA, shared }).get()?.name).toBe("alice");
    expect(createSessionStore({ tab: storage(), shared }).get()?.name).toBe("bob");
    // Alice signing out does not sign Bob out.
    a.signOut();
    expect(createSessionStore({ tab: storage(), shared }).get()?.name).toBe("bob");
  });

  it("drops an expired session and keeps a token that came with the page", () => {
    const store = createSessionStore({ now: () => 2_000_000 });
    store.signIn(signedToken("alice", 1999));
    expect(store.get()).toBeNull();
    expect(createSessionStore({ fixedToken: "dev" }).get()?.token).toBe("dev");
  });
});
