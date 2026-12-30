# Scoremap discovery

Per-driver files here record **where a live score lives in emulated memory**
and how to decode it, so the browser and the verifier can read it without
guessing. The file format is pinned in `docs/contracts/scoremap.md` and the
schema lives in `packages/protocol/src/scoremap.ts`.

A file is `core/scoremap/<driver>.json`:

```json
{
  "v": 1,
  "players": [
    { "slot": 0, "cpu": ":maincpu", "space": "program",
      "addr": "0x4e80", "len": 3, "format": "bcd", "endian": "little" }
  ]
}
```

The web app serves these files at `/static/scoremap/<driver>.json`; a missing
file means no live score in the browser, but `pnpm test` requires one for every game
of the lobby, with every player of its `maxPlayers`. All 12 games have one, and
`e2e/scores.e2e.ts` plays them to check it. `hiscore.dat`
(`mame/plugins/hiscore/hiscore.dat`) already lists addresses for many games and
is a good first hint — **gridlee has no entry**, so it must be found below.

## Finding the address

You are looking for a small region of RAM whose **contents track the on-screen
score**. Prefer the built-in Cheat Search (no rebuild); fall back to the MAME
debugger if needed.

### Option A — Cheat Search (recommended, release build)

1. Build a native binary for the driver (this applies the netplay patch only for
   the build and reverts it afterwards):

   ```sh
   core/build-native.sh gridlee          # leaves ./mame/gridlee
   ```

2. Run with the cheat engine and the free ROMs:

   ```sh
   ./mame/gridlee -rompath roms -cheat   # ROMs live in roms/ (gitignored)
   ```

3. In game, open **Tab → Cheat → Cheat Search**:
   - **Start** the search; snapshot the current value while the score is its
     initial value (usually 0) with **`==` (Equal)**.
   - Play to a known score (e.g. 100) and search **`==` 100**, or use
     **`>` / `<` / `Changed`** to narrow while the score moves.
   - Repeat until one address (or a few) remain.
4. **Watch** the candidates (Add Watch) and verify: the value must rise with the
   score, survive a screen wipe, and not reset spuriously. Pick the stable one.
5. Note the address-space details and the byte layout:
   - `cpu`: the CPU device tag (`:maincpu` for gridlee).
   - `space`: `program` (gridlee's program RAM is `0x0080-0x07ff`).
   - `len`: how many bytes the score occupies (BCD scores are usually
     `ceil(digits / 2)` bytes; a 6-digit score is 3).
   - `format`: `bcd` for packed-decimal, `binary` for a plain integer.
6. **Verify the decode.** Put the bytes into the entry, compute the number your
   decoder would produce (docs/contracts/scoremap.md), and confirm it **equals
   the on-screen score**. If it is bit-reversed or nibble-swapped, flip
   `endian`; if it is wrong in a way swapping cannot fix, re-check the address.
7. Repeat steps 3-6 in 2-player mode for `slot: 1` (it usually has its own
   address) and add it to the same file.

### Option B — the MAME debugger (needs a debug build)

MAME's interactive debugger is compiled out of release builds; switching it on
in an existing tree requires regenerating the makefile, so build fresh:

```sh
make -C mame SUBTARGET=gridlee \
  SOURCES="src/mame/bally/gridlee.cpp,src/mame/bally/gridlee_a.cpp,src/mame/bally/gridlee_v.cpp" \
  IGNORE_GIT=1 DEBUG=1 SYMBOLS=1 -j"$(nproc)"
./mame/gridlee -debug -rompath roms
```

In the debugger: `wp` a write watchpoint over the likely RAM window
(`0x80-0x7ff` for gridlee), watch for the byte that changes on scoring, then
`memory` inspect it and confirm the value matches the display. (`help` lists
commands.) Note the debugger addresses are the same CPU-space addresses the
scoremap uses.

### Option C — in-browser cheat search (no native MAME)

When the native MAME UI is hard to reach (e.g. a remote/thin client), use the
dev-only **in-browser** cheat search (T47). It drives the same WASM core the game
runs on and reads program RAM through the core's `readMemory` hook, so it sees
exactly the memory the score lives in.

```sh
pnpm --filter @wma/web dev
# then open:  http://localhost:5173/?cheatsearch=1#/game/<driver>
```

A panel appears top-right. Workflow:

1. Play until the score is a known value (at the start of a credit it is 0).
2. Click **Reset (score 0)**.
3. Play to a new known score. The game's keyboard capture eats typed keys and
   clipboard paste, so press **Pause game**, read the score off the frozen
   screen, enter it with the on-screen keypad (no keyboard needed), pick
   `len`/`format`/`endian` (start with `3` / `bcd` / `little`), click **Filter**,
   then **Resume game**.
4. If **Filter** leaves 0 candidates, the encoding guess is wrong: click
   **Scan decode**, which tries every `len`×`format`×`endian` — packed BCD/binary
   *and* unpacked (one decimal digit per byte) — for the score and its ×10/×100
   scalings, listing the combinations that match with their addresses.
5. If the scan still finds nothing, the score is outside your window. Pick the
   range from the driver's memory map (e.g. nemesis/twinbee work RAM is
   `0x20000-0x27fff`, so `?cheatsearch=1&base=0x20000&size=0x8000`), not from the
   `hiscore.dat` table address.
6. Repeat until one address remains; check the shown hex bytes decode to the
   on-screen score (flip `endian` if scrambled).
7. **Print JSON entry** logs (and copies) the ready-to-paste `players[]` entry.

The window defaults to `:maincpu`/`program` `0x0..0x10000`. For a driver whose
score sits higher (e.g. twinbee `0x1f580`, twincobr `0x315a2`), pass the range and
CPU: `?cheatsearch=1&base=0x1e000&size=0x4000#/game/twinbee`. `hiscore.dat`
(see above) is a good hint for where each game's RAM is. The tool is inert
without `?cheatsearch=1` and is never included in a production build. While it is
armed the game's fullscreen request is suppressed (the canvas still fills the
window), so the panel stays clickable.

### 16-bit CPUs and scaled scores

Two things trip up score discovery on 68k / V30 boards; check both before giving
up on an address.

**1. Byte-lane reads (T50).** `netplay_read_bytes` must select the byte within the
native element (a 16-bit word), not read the element's first byte. Before T50 it
returned each word's **low byte for both lanes**, so *every* value was wrong and
nothing ever matched — e.g. twincobr's ROM at `0x0` read as `03 03 00 00 02 02 94 94`
instead of the real interleaved `00 03 20 00 00 02 01 94`. This is fixed in
`core/patches/netplay/netplay.cpp` (lane via `lowmask` + `BYTE8_XOR_BE/LE`, matching
MAME's own `direct_mem_read`); **a core built before the fix (or the 8-bit twinbee
core, which is unaffected) will never find a 16-bit score.** If a 16-bit driver's
reads look like each byte is duplicated (`xx xx`), rebuild the core. Note ordinary
data can also be genuinely mirrored (`xx xx` pairs) — that alone is not the bug;
the ROM cross-check above is the reliable test.

**2. Scores without their last zero (`multiplier`).** Many games keep the score
divided by 10 and only draw the last 0. If the search finds the score ×10, look one
byte lower before you believe it: the cell found starts in the middle of the score.
Twin Cobra was mapped like that (`0x3184e`, `"divisor": 10`) and lost every digit
above 99,990. The whole score is four bytes from `0x3184c`:

```json
{ "slot": 0, "cpu": ":maincpu", "space": "program",
  "addr": "0x3184c", "len": 4, "format": "bcd", "endian": "big", "multiplier": 10 }
```

**Check the high digits and the other player.** A low score fits many wrong cells.
Write a big score such as 1234560 into a save state (`Core.save()`, change the bytes,
`Core.load()`), play on until the player scores, and compare with the picture. In a
game where players take turns, also watch the value while the turn changes: it can be
the other player's for a few seconds (`elsewhere` in docs/contracts/scoremap.md).

**Discovery tips on 16-bit boards.** Use `?scorewatch=1&base=…` to log RAM while you
play, then correlate with the on-screen score:
- a **score** increases **irregularly** (jumps with kills); a **timer** increases at
  a near-constant rate and often saturates — don't pick those;
- the score cell should be **non-decreasing** across the session;
- scores on these boards usually end in 0, which may be missing from memory.

### If no stable cell exists

Some games draw the score from regenerated tiles/video RAM with no numeric cell
in RAM. If Cheat Search finds nothing stable, that driver has no readable live
score. `pnpm test` requires a score map for every game of the lobby, so stop and ask
the project's owner instead of committing a wrong address or weakening the test.

## Using the discovered address

1. Write `core/scoremap/<driver>.json`.
2. Reload the page. The web app reads the file from here, so no core is built or
   published for it.
3. In the verifier (T33) `verify.lua` reads the same file's `addr`/`len`/`format`
   to read the final score on replay.
