import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { findGame, parseCatalogue } from "./catalogue";

const HEX40 = "b".repeat(40);
const HEX64 = "a".repeat(64);

function valid(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    driver: "gridlee",
    title: "Gridlee",
    coreVersion: HEX64,
    mameCommit: HEX40,
    romHash: HEX64,
    supportsSave: true,
    netplayMode: "lockstep",
    maxPlayers: 2,
    romLicensed: true,
    coreBaseUrl: "/static/cores/gridlee",
    romZipUrl: "/roms/gridlee.zip",
    ...overrides,
  };
}

describe("parseCatalogue", () => {
  it("accepts a valid catalogue", () => {
    expect(parseCatalogue([valid()])).toEqual([valid()]);
  });

  it("rejects a non-array value", () => {
    expect(() => parseCatalogue({ games: [] })).toThrow(/array/);
  });

  it("rejects a non-object entry", () => {
    expect(() => parseCatalogue(["nope"])).toThrow(/object/);
  });

  it("rejects an empty driver", () => {
    expect(() => parseCatalogue([valid({ driver: "" })])).toThrow(/driver/);
  });

  it("rejects a non-hex core version", () => {
    expect(() => parseCatalogue([valid({ coreVersion: "xyz" })])).toThrow(
      /coreVersion/,
    );
  });

  it("rejects a bad mame commit", () => {
    expect(() => parseCatalogue([valid({ mameCommit: "abc" })])).toThrow(
      /mameCommit/,
    );
  });

  it("rejects a bad rom hash", () => {
    expect(() => parseCatalogue([valid({ romHash: "abc" })])).toThrow(/romHash/);
  });

  it("rejects an unknown netplay mode", () => {
    expect(() =>
      parseCatalogue([valid({ netplayMode: "peer" })]),
    ).toThrow(/netplayMode/);
  });

  it("accepts rollback with a save-capable driver and a bounded window", () => {
    const entry = parseCatalogue([
      valid({ netplayMode: "rollback", rollbackWindow: 4 }),
    ])[0];
    expect(entry?.netplayMode).toBe("rollback");
    expect(entry?.rollbackWindow).toBe(4);
  });

  it("rejects rollback without save support", () => {
    expect(() =>
      parseCatalogue([valid({ netplayMode: "rollback", supportsSave: false })]),
    ).toThrow(/rollback/);
  });

  it.each([1, 9, 2.5, "4"])(
    "rejects an invalid rollback window (%s)",
    (window) => {
      expect(() =>
        parseCatalogue([valid({ netplayMode: "rollback", rollbackWindow: window })]),
      ).toThrow(/rollbackWindow/);
    },
  );

  it("rejects a non-positive maxPlayers", () => {
    expect(() => parseCatalogue([valid({ maxPlayers: 0 })])).toThrow(
      /maxPlayers/,
    );
  });

  it("accepts how the screen stands, and nothing else (T58)", () => {
    expect(parseCatalogue([valid({ screen: "vertical" })])[0]?.screen).toBe("vertical");
    expect(() => parseCatalogue([valid({ screen: "round" })])).toThrow(/screen/);
  });

  it("rejects non-boolean flags", () => {
    expect(() => parseCatalogue([valid({ supportsSave: "yes" })])).toThrow(
      /supportsSave/,
    );
    expect(() => parseCatalogue([valid({ romLicensed: 1 })])).toThrow(
      /romLicensed/,
    );
  });

  it("rejects empty URLs", () => {
    expect(() => parseCatalogue([valid({ coreBaseUrl: "" })])).toThrow(
      /coreBaseUrl/,
    );
    expect(() => parseCatalogue([valid({ romZipUrl: "" })])).toThrow(
      /romZipUrl/,
    );
  });

  it("rejects duplicate drivers so lookups stay unambiguous", () => {
    expect(() => parseCatalogue([valid(), valid()])).toThrow(/duplicate/);
  });

  it("accepts and preserves extraRomZips (parent/device ROMs)", () => {
    const extra = [{ url: "/roms/gemini.zip", name: "gemini.zip" }];
    const parsed = parseCatalogue([valid({ extraRomZips: extra })]);
    expect(parsed[0]?.extraRomZips).toEqual(extra);
  });

  it("accepts phone controls and rejects unknown ones (T76)", () => {
    expect(parseCatalogue([valid({ controls: "phone" })])[0]?.controls).toBe("phone");
    expect(() => parseCatalogue([valid({ controls: "mouse" })])).toThrow(/controls/);
  });

  it("rejects a malformed extraRomZips entry", () => {
    expect(() => parseCatalogue([valid({ extraRomZips: "gemini.zip" })])).toThrow(
      /extraRomZips/,
    );
    expect(() =>
      parseCatalogue([valid({ extraRomZips: [{ url: "" }] })]),
    ).toThrow(/extraRomZips\[0\]\.url/);
  });
});

describe("committed catalogue (packages/web/public/games.json)", () => {
  const games = parseCatalogue(
    JSON.parse(
      readFileSync(
        fileURLToPath(new URL("../../public/games.json", import.meta.url)),
        "utf8",
      ),
    ),
  );

  it("parses and lists the expected drivers", () => {
    expect(games.map((game) => game.driver)).toEqual([
      "gridlee",
      "twinbee",
      "raiden",
      "raiden2",
      "twincobr",
      "commando",
      "jackal",
      "rygar",
      "tankfrce",
      "gwar",
      "geminij",
      "tigerh",
    ]);
  });

  it("marks the commercial ROMs unlicensed for local-dev only", () => {
    for (const driver of [
      "twinbee",
      "raiden",
      "raiden2",
      "twincobr",
      "commando",
      "jackal",
      "rygar",
      "tankfrce",
      "gwar",
    ]) {
      expect(findGame(games, driver)?.romLicensed).toBe(false);
    }
    expect(findGame(games, "gridlee")?.romLicensed).toBe(true);
  });

  it("gives Raiden the phone controls, and keeps it a two-player online game (T76)", () => {
    expect(findGame(games, "raiden")).toMatchObject({
      controls: "phone",
      maxPlayers: 2,
      netplayMode: "rollback",
    });
  });

  it("catalogues twincobr as lockstep (T62: DSP and CRTC reloads patched)", () => {
    const entry = findGame(games, "twincobr");
    expect(entry?.supportsSave).toBe(true);
    expect(entry?.netplayMode).toBe("lockstep");
  });

  it("catalogues gwar as lockstep (T63: save state and dial patched)", () => {
    const entry = findGame(games, "gwar");
    expect(entry?.supportsSave).toBe(true);
    expect(entry?.netplayMode).toBe("lockstep");
  });

  it("geminij mounts its parent set and tigerh its device ROM", () => {
    expect(findGame(games, "geminij")?.extraRomZips).toEqual([
      { url: "/roms/gemini.zip", name: "gemini.zip" },
    ]);
    expect(findGame(games, "tigerh")?.extraRomZips).toEqual([
      { url: "/roms/m68705p5.zip", name: "m68705p5.zip" },
    ]);
  });
});

describe("findGame", () => {
  const entries = parseCatalogue([valid()]);

  it("returns the matching entry", () => {
    expect(findGame(entries, "gridlee")?.title).toBe("Gridlee");
  });

  it("returns undefined for an unknown driver", () => {
    expect(findGame(entries, "pacman")).toBeUndefined();
  });
});
