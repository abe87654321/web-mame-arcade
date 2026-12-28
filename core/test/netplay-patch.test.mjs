import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const testDir = dirname(fileURLToPath(import.meta.url));
const core = join(testDir, "..");
const repo = join(core, "..");
const mame = join(repo, "mame");
const apply = join(core, "patches", "apply.sh");

const run = (...args) =>
  spawnSync("bash", [apply, ...args], { encoding: "utf8", cwd: repo });
const git = (...args) =>
  spawnSync("git", ["-C", mame, ...args], { encoding: "utf8" });

const mameReady = () => existsSync(join(mame, "makefile"));

// New files apply.sh copies into the tree, and tracked files it edits.
const NEW_FILES = ["src/emu/netplay.h", "src/emu/netplay.cpp", "scripts/resources/emscripten/netplay_post.js"];
const MODIFIED = [
  "src/emu/machine.cpp",
  "src/emu/ioport.cpp",
  "src/emu/ioport.h",
  "src/mame/snk/snk.cpp",
  "3rdparty/ymfm/src/ymfm_opl.cpp",
  "src/devices/video/mc6845.cpp",
  "src/devices/video/mc6845.h",
  "src/mame/toaplan/toaplan_dsp.cpp",
  "src/mame/toaplan/toaplan_dsp.h",
  "src/mame/toaplan/twincobr.cpp",
  "src/emu/save.h",
  "src/emu/save.cpp",
  "scripts/src/emu.lua",
  "scripts/genie.lua",
];

const porcelain = () => {
  const r = git("status", "--porcelain");
  assert.equal(r.status, 0, r.stderr);
  const tracked = [];
  const untracked = [];
  for (const raw of r.stdout.split("\n")) {
    if (!raw.trim()) continue;
    const code = raw.slice(0, 2);
    const path = raw.slice(3);
    if (code.includes("?")) untracked.push(path);
    else tracked.push({ code, path });
  }
  return { tracked, untracked };
};

test("apply.sh --help names its subcommands and exits 0", () => {
  const r = run("--help");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /apply/);
  assert.match(r.stdout, /revert/);
  assert.match(r.stdout, /status/);
  assert.match(r.stdout, /hash/);
});

test("unknown subcommand is rejected", () => {
  const r = run("frobnicate");
  assert.notEqual(r.status, 0);
});

test("hash prints one stable lowercase 64-hex line", () => {
  const a = run("hash");
  const b = run("hash");
  assert.equal(a.status, 0, a.stderr);
  assert.match(a.stdout.trim(), /^[0-9a-f]{64}$/);
  assert.equal(a.stdout.trim(), b.stdout.trim());
});

test("apply -> status -> revert keeps the mame tree pristine", (t) => {
  if (!mameReady()) {
    t.skip("mame/ submodule not initialised");
    return;
  }
  // Pre-existing untracked build outputs (scripts/*.a) are expected; only
  // tracked files must be clean for the revert assertion to be meaningful.
  assert.deepEqual(porcelain().tracked, [], "precondition: mame has tracked changes");

  try {
    const applied = run("apply");
    assert.equal(applied.status, 0, applied.stderr);

    const status = run("status");
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /applied/);

    const { tracked, untracked } = porcelain();
    for (const f of MODIFIED) {
      assert.ok(
        tracked.some((e) => e.path === f && e.code.includes("M")),
        `expected modified ${f}, got:\n${JSON.stringify(tracked)}`,
      );
    }
    for (const f of NEW_FILES) {
      assert.ok(untracked.includes(f), `expected new ${f}, got:\n${JSON.stringify(untracked)}`);
    }

    // Idempotent: a second apply must not fail or double-patch.
    const again = run("apply");
    assert.equal(again.status, 0, again.stderr);

    const reverted = run("revert");
    assert.equal(reverted.status, 0, reverted.stderr);
    const after = porcelain();
    assert.deepEqual(after.tracked, [], "revert left tracked changes in mame");
    for (const f of NEW_FILES) {
      assert.ok(!after.untracked.includes(f), `revert left ${f} in mame`);
      assert.ok(!existsSync(join(mame, f)), `revert left ${f} on disk`);
    }
    assert.match(run("status").stdout, /not applied/);
  } finally {
    run("revert"); // never leave the tree patched on failure
  }
});

test("revert on a clean tree is a no-op that exits 0", (t) => {
  if (!mameReady()) {
    t.skip("mame/ submodule not initialised");
    return;
  }
  const r = run("revert");
  assert.equal(r.status, 0, r.stderr);
});

test("every cwrap symbol in netplay_post.js is declared by the C++ module", () => {
  const glue = readFileSync(join(core, "patches", "netplay", "netplay_post.js"), "utf8");
  const header = readFileSync(join(core, "patches", "netplay", "netplay.h"), "utf8");
  const source = readFileSync(join(core, "patches", "netplay", "netplay.cpp"), "utf8");
  const decls = header + "\n" + source;
  const names = [...glue.matchAll(/cwrap\(\s*['"]([A-Za-z0-9_]+)['"]/g)].map((m) => m[1]);
  assert.ok(names.length > 0, "netplay_post.js declares no cwrap symbols");
  for (const name of names) {
    assert.match(decls, new RegExp(`\\b${name}\\b`), `no C++ declaration for ${name}`);
  }
});

test("netplay derives the start/coin player from the IPT type (T54)", () => {
  const source = readFileSync(join(core, "patches", "netplay", "netplay.cpp"), "utf8");
  // Some drivers declare START2/COIN2 without PORT_PLAYER, so field.player()
  // stays 0; the binding must read the player from the IPT type range, and both
  // the bit map and the per-player bucket must use that derived player.
  assert.match(source, /int wire_player\(ioport_field &field\)/);
  assert.match(source, /type >= IPT_START1 && type <= IPT_START10/);
  assert.match(source, /type >= IPT_COIN1 && type <= IPT_COIN12/);
  const bind = source.slice(
    source.indexOf("void build_bindings"),
    source.indexOf("Bytes the netplay snapshot"),
  );
  assert.match(bind, /int const player = wire_player\(field\)/);
  assert.match(bind, /s_fields\[player\]\[bit\]/);
});

test("rotary dials are driven by the wire and carried in snapshots (T63)", () => {
  const read = (name) => readFileSync(join(core, "patches", "netplay", name), "utf8");
  const source = read("netplay.cpp");
  const patch = read("0013-netplay-dial.patch");
  // MAME's default dial keys (Z/X) are also the app's default fire keys, so a
  // bound dial must never read the local OSD while netplay is active.
  assert.match(patch, /if \(!netplay_dial\)\n\+\s*rawvalue = machine\.input\(\)\.seq_axis_value/);
  assert.match(patch, /netplay_dial \? netplay_dial_pressed\(m_field, false\)/);
  assert.match(patch, /netplay_dial \? netplay_dial_pressed\(m_field, true\)/);
  const save = source.slice(source.indexOf("int netplay_save_state"), source.indexOf("int netplay_load_state"));
  const load = source.slice(source.indexOf("int netplay_load_state"), source.indexOf("void netplay_set_frame"));
  assert.match(save, /get_tracking_state\(\)/);
  assert.match(load, /set_tracking_state\(state\)/);
});

test("turn-taking games read each player's own controls, picture upright (T74)", () => {
  const read = (name) => readFileSync(join(core, "patches", "netplay", name), "utf8");
  const source = read("netplay.cpp");
  assert.match(source, /TURN_TAKING_DRIVERS\[\] = \{ "gridlee", "commando", "rygar" \}/);
  // Selected before the first frame, while the machine is still frozen at boot.
  const activate = source.slice(source.indexOf("void try_activate"), source.indexOf("void inject"));
  assert.match(activate, /select_own_controls\(\*machine\);\n\ts_active = true/);
  // Gridlee's trackball follows the direction bits, never the local keyboard.
  assert.match(source, /case IPT_TRACKBALL_X:\s+return \{ 2, 3 \}/);
  assert.match(source, /case IPT_TRACKBALL_Y:\s+return \{ 0, 1 \}/);
  const patch = read("0020-own-controls.patch");
  assert.match(patch, /if \(netplay_keep_upright\(\)\)\n\+\t\tstate = 0;/);
  // Smoothing uses timing that is not in the save state.
  assert.match(patch, /m_interpolate && !netplay_dial_bound\(m_field\)/);
  assert.match(patch, /flip = m_cocktail_flip && !netplay_keep_upright\(\)/);
});

test("the Y8950 saves its ADPCM engine (T63)", () => {
  const patch = readFileSync(
    join(core, "patches", "netplay", "0014-y8950-save.patch"),
    "utf8",
  );
  assert.match(patch, /y8950::save_restore/);
  assert.match(patch, /^\+\tm_adpcm_b\.save_restore\(state\);$/m);
});

test("loading a state does not re-drive the DSP or the CRTC's screen (T62)", () => {
  const read = (name) => readFileSync(join(core, "patches", "netplay", name), "utf8");
  // Both hooks scheduled work the uninterrupted machine never did, so every
  // reload diverged; the lines and screen timers they touched are saved state.
  assert.match(read("0016-toaplan-dsp-postload.patch"), /^-\tdsp_int_w\(m_dsp_on\);$/m);
  assert.match(read("0017-mc6845-postload.patch"), /^\+\trecompute_parameters\(true, false\);$/m);
});

test("snapshots and hashes run the timers already due first (T62)", () => {
  // A load discards pending temporary timers, so the boot snapshot must not
  // be taken (or applied) while the machine reset's own are still queued.
  const source = readFileSync(join(core, "patches", "netplay", "netplay.cpp"), "utf8");
  for (const [name, access] of [
    ["int netplay_save_state(", "write_buffer("],
    ["int netplay_load_state(", "read_buffer("],
    ["uint32_t netplay_hash(", "write_buffer("],
  ]) {
    const body = source.slice(source.indexOf(name));
    const settle = body.indexOf("run_due_timers(*machine);");
    assert.ok(settle > 0 && settle < body.indexOf(access), `${name} must settle first`);
  }
});

test("netplay_read_bytes selects the byte lane for wider-than-byte spaces (T50)", () => {
  const source = readFileSync(join(core, "patches", "netplay", "netplay.cpp"), "utf8");
  const body = source.slice(source.indexOf("int netplay_read_bytes"));
  // Must mask the low address bits and pick the lane by endianness, like
  // MAME's own direct read; reading the raw get_read_ptr byte returns the low
  // byte of every 16-bit word (the T50 bug).
  assert.match(body, /lowmask/, "read_bytes must compute the native-element low mask");
  assert.match(body, /get_read_ptr\(a & ~lowmask\)/, "read_bytes must align to the native element");
  assert.match(body, /BYTE8_XOR_BE\(a\) & lowmask/, "read_bytes must pick the BE lane");
  assert.match(body, /BYTE8_XOR_LE\(a\) & lowmask/, "read_bytes must pick the LE lane");
});
