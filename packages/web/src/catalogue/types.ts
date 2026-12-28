/**
 * Static game catalogue (T13). One entry per driver the arcade exposes; the
 * frontend reads this before the API/DB exist (T34). Field names mirror the
 * `games` table in docs/contracts/db-schema.sql; coreVersion is the core_hash
 * (docs/contracts/core-version.md) and mameCommit is the 40-hex build commit.
 */

export type NetplayMode = "none" | "lockstep" | "rollback";

/**
 * A ROM zip MAME needs in addition to the driver's own zip: the parent set of a
 * clone (e.g. `gemini.zip` for `geminij`) or a required device/bios ROM (e.g.
 * `m68705p5.zip` for `tigerh`). `name` must match the MAME set name because
 * MAME selects sets by the zip's base name under `-rompath`.
 */
export interface RomZipRef {
  url: string;
  name: string;
}

export interface GameEntry {
  /** MAME driver name, e.g. "gridlee" (but see `machine`). Unique across the catalogue. */
  driver: string;
  /**
   * The MAME driver to run, when it is not `driver`: a second entry for the same
   * game with other controls shares its core, ROM and lobby picture (T76).
   */
  machine?: string;
  /**
   * "touch": a one-player game steered with fingers on the screen (T76).
   * "phone": the same when it is played alone on a phone or tablet; on a
   * computer and online it has the usual controls (T77).
   */
  controls?: "touch" | "phone";
  title: string;
  /** Short description for the lobby, e.g. "Vertical shooter" (T59). */
  genre?: string;
  /** Name of the lobby picture (`app/pixel-art.ts`); unknown = a joystick. */
  art?: string;
  /** core_hash: sha256 of the served WASM core. */
  coreVersion: string;
  /** mame/ commit the core was built from (40-hex). */
  mameCommit: string;
  /** rom_hash: sha256 of the served ROM zip (contracts/core-version.md). */
  romHash: string;
  supportsSave: boolean;
  netplayMode: NetplayMode;
  /**
   * Correctable-frame window for rollback, 2..8 (T40). Smaller windows cost
   * less CPU per correction; omitted means 8.
   */
  rollbackWindow?: number;
  maxPlayers: number;
  /**
   * How the cabinet's monitor stands: "horizontal" is a 4:3 picture (ROT0 or
   * ROT180 in the MAME driver), "vertical" 3:4 (ROT90, ROT270). Tells the page
   * where the game picture is, so panels can stay off it. Omitted = unknown.
   */
  screen?: "horizontal" | "vertical";
  romLicensed: boolean;
  /** Directory URL holding manifest.json and mame<driver>.{js,wasm}. */
  coreBaseUrl: string;
  /** URL of the ROM zip mounted into the core. */
  romZipUrl: string;
  /**
   * Extra zips MAME needs (parent set / device ROM); mounted alongside
   * `romZipUrl` under `-rompath`. Omitted when the game is a self-contained set.
   */
  extraRomZips?: readonly RomZipRef[];
}
