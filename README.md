<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
  <img src="assets/logo.svg" alt="Web MAME Arcade" width="520">
</picture>

<br>

**Arcade games in the browser, played together online.**

[![CI](https://github.com/abe87654321/web-mame-arcade/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/abe87654321/web-mame-arcade/actions/workflows/ci.yml)

[What's new](#whats-new) ·
[Getting started](#getting-started) ·
[Controls](#controls) ·
[Supported games](#supported-games) ·
[Architecture](#architecture) ·
[Documentation](#documentation)

</div>

Web MAME Arcade runs [MAME](https://www.mamedev.org/), compiled to WebAssembly, in each player's
browser. Players in a room exchange button inputs instead of video, so every browser computes the
same game. Watchers follow a match live by replaying those same inputs.

## Features

- **Play in the browser.** The emulator and the game run on the player's own machine, with keyboard
  and gamepad support, remappable controls, and an auto-fire toggle (left Ctrl, or the gamepad's X
  button).
- **Play on a phone.** Every game is steered with your fingers, alone or online. A phone and
  a computer can play together.
- **Lobby.** One page with every game, the open rooms, a player or watcher choice, and scoreboards.
- **Play online.** Inputs travel directly between browsers over WebRTC. Matches run in lockstep, or
  with rollback on selected games, and recover from a detected desync. If one player leaves, the other
  keeps playing.
- **Stream play.** One computer runs the game and sends picture and sound to the others, who need no
  ROM. Each guest can switch between ordinary video and
  [PyroWave](https://github.com/Themaister/pyrowave), which has less delay but needs a fast network.
- **Watch live.** Open rooms and streams have a Watch button, also when every seat is taken. In an online
  match, the host can also share video through LiveKit.
- **Watch again.** Every online match is recorded as a small input log that can be replayed from the
  start.
- **Verified scores (in development).** The server will replay each match in native MAME before a
  score reaches the leaderboard.
- **Six languages.** 中文 (the default), 日本語, Deutsch, Français, Español and العربية, switched on
  the home page and remembered per browser. Arabic reads right-to-left while the game picture stays
  left-to-right, and games keep their era names (兵蜂, 戦場の狼, 赤色要塞, ...).

## What's new

December 2026:

- **Finger controls** for all 12 games on phones and tablets, with a Config menu.
- **Games lobby** with accounts, open rooms, scoreboards and optional pictures of the real games.
- **Two more online games:** Twin Cobra and Guerrilla War. All 12 games can now be played online.
- **Stream play**, with watchers and the PyroWave picture.
- **Less delay online.** Button delay no longer builds up during a match, and watchers no longer run
  3 seconds behind.
- **Steadier matches.** Fixes for games drifting apart, for player 2's controls in Gridlee, Commando and
  Rygar, and for music cutting out.
- **Play alone** now uses the same keys and gamepad settings as online play.

The [task list](docs/tasks/README.md) has the details of each change.

## Project status

The project is under active development and has no production release yet.

| Area | Status |
| --- | --- |
| Solo play, online play, stream play, spectating and replays | Implemented |
| Finger controls on phones and tablets | Implemented for all 12 games |
| Accounts, game catalogue and leaderboard API | Implemented |
| Score verification | In progress: the native replay step does not work yet (T48) |
| Production deployment | Planned (T42) |

Task numbers refer to the [task list](docs/tasks/README.md).

## Supported games

| Game | Driver | Online play | Finger controls |
| --- | --- | --- | --- |
| Commando | `commando` | Lockstep | Yes |
| Gemini Wing | `geminij` | Lockstep | Yes |
| Gridlee | `gridlee` | Lockstep | Yes |
| Guerrilla War | `gwar` | Lockstep | Yes |
| Jackal | `jackal` | Lockstep | Yes |
| Raiden | `raiden` | Rollback | Yes |
| Raiden II | `raiden2` | Lockstep | Yes |
| Rygar | `rygar` | Lockstep | Yes |
| Tank Force | `tankfrce` | Lockstep | Yes |
| Tiger-Heli | `tigerh` | Lockstep | Yes |
| Twin Cobra | `twincobr` | Lockstep | Yes |
| TwinBee | `twinbee` | Lockstep | Yes |

Online matches are for two players. Gridlee is the only game here whose ROM is free to download, so
it is the best one to start with. The catalogue lives in
[`packages/web/public/games.json`](packages/web/public/games.json).

## Getting started

The repository contains no ROMs and no prebuilt emulator cores, so you build a core before the first
game will run.

### Requirements

- Node.js 24 and pnpm 11.5.2
- emsdk 6.0.2, to build the WebAssembly cores
- Docker with Docker Compose, for accounts, online play and scores

### 1. Install

```sh
git clone --recurse-submodules https://github.com/abe87654321/web-mame-arcade.git
cd web-mame-arcade
pnpm install
```

### 2. Add a ROM

Download Gridlee from the [MAME free ROMs page](https://www.mamedev.org/roms/) and save it as
`roms/gridlee.zip`. The file's SHA-256 must match `romHash` in the catalogue. The `roms/` directory
is ignored by Git.

### 3. Build the core

```sh
core/build-wasm.sh gridlee     # compiles MAME, which takes a while
core/publish-web.sh gridlee    # copies the core into the web app and updates the catalogue
```

Repeat steps 2 and 3 with the driver name of each game you want to play. Gemini Wing also needs
`roms/gemini.zip`, and Tiger-Heli also needs `roms/m68705p5.zip`. After an update that changes a
game's `coreVersion` in the catalogue, build and publish that game again, or it will not load.

### 4. Play

```sh
pnpm arcade
```

This starts the database in Docker, the API, the relay and the web app. Open <http://localhost:5173>,
create an account and choose a game. On the game's page you choose to be a player or a watcher, and open
or join a room. Your best scores appear on the home page.

- **Another computer or a phone:** open `http://<this computer's address>:5173` there. Every open room is listed on
  the page, so there is no link to send.
- **Two players on one computer:** use two browser windows. Each window keeps its own account: sign out
  in one of them and sign in as the other player.
- **Your own PostgreSQL:** set `WMA_PG_URL` and Docker is not needed.

Scores come from each player's browser and are not verified yet. A game needs a
[score map](core/scoremap/README.md) before its score can be read; all 12 games have one, for both players.

The lobby shows a drawn picture for each game. To show the real game instead, put a PNG of its screen in
`packages/web/public/static/faces/<driver>.png`, which Git ignores
([how to take one](docs/07-roms-licensing-security.md)).

To play alone without an account, `pnpm --filter @wma/web dev` is enough.

## Controls

These are the default keys for player 1. The **Controls** button in a game changes the keys and assigns
gamepads.

| Action | Key |
| --- | --- |
| Move | Arrow keys |
| Buttons 1 to 4 (fire, bomb and so on) | `Z` `X` `C` `V` |
| Buttons 5 and 6 (turn the aim in Guerrilla War) | `A` `S` |
| Insert coin | `5` |
| Start | `1` |
| Full screen | `F11` |

On a phone or tablet, the games marked "Yes" under [Supported games](#supported-games) use fingers,
alone, online and in stream play:

- **Drag** to move, or **tap** a place to go there. Firing is automatic.
- **Touch with a second finger** for a bomb (a grenade in Jackal, the tail gun in Gemini Wing, nothing in
  Gridlee).
- **TwinBee** is a little different: a tap does not move the ship, a second finger bombs the ground without
  stopping it, and a **double tap** turns automatic fire off and on, so that you can keep a bell's color.
- **Tank Force** is driven: drag and hold to go up, down, left or right, and lift the finger to stop. A
  **double tap** turns automatic fire off and on. There is one button, so a second finger does nothing.
- **Commando** runs the same way in eight directions, and a second finger throws a grenade up the screen without
  stopping him. Two players take turns: player 2 puts in two coins and presses Start.
- **Rygar** runs, climbs and crouches with the same finger, and a second finger jumps while he runs on. A **double
  tap** turns the automatic attacks off and on; while they are off, a tap attacks once. Two players take turns as in
  Commando, and each can continue with their own coin and Start.
- **Guerrilla War** runs the same way and aims where he runs. **Slide a second finger** to aim another way while he runs
  on, or **tap with it** to throw a grenade and to get in or out of a tank. A **double tap** turns automatic fire off and
  on, to spare the hostages. Player 2 can join at any time, and one coin of player 2 is two credits.
- **Config** opens a menu with Coin, Start, finger sensitivity, top speed and auto continue. When you play
  Raiden, Raiden II, Twin Cobra or Gemini Wing alone, it can also slow the enemies.

## Architecture

```mermaid
flowchart LR
  P1["Player 1<br/>MAME in WebAssembly"] <-->|"inputs, WebRTC"| P2["Player 2<br/>MAME in WebAssembly"]
  P1 -->|"inputs, WebSocket"| R["Relay"]
  P2 -->|"inputs, WebSocket"| R
  R -->|"input stream"| V["Watchers<br/>MAME in WebAssembly"]
  R -->|"input log"| W["Verifier<br/>native MAME"]
  W -->|"verified scores"| DB[("PostgreSQL")]
  A["API"] <--> DB
```

This is the target design for online matches. The path from the relay through the verifier is still in
progress. Stream play works differently: only the host runs MAME, and the others receive its picture.

- **Determinism** makes it work. The same core, ROM, settings and inputs must always give the same
  result, so the MAME commit and toolchain are pinned in
  [`core/versions.json`](core/versions.json).
- **Online play** starts every browser from the same state. Regular state hashes detect a desync, and
  a snapshot from the host repairs it.
- **Verification** never trusts a score sent by a browser. It replays the match's input log instead.

### Repository layout

| Path | Contents |
| --- | --- |
| [`packages/web`](packages/web) | Browser app: lobby, emulator wrapper, controls, online play, streaming, viewer and replays |
| [`packages/relay`](packages/relay) | WebSocket relay: rooms, signalling, input logs and spectators |
| [`packages/api`](packages/api) | REST API: accounts, catalogue, matches and leaderboards |
| [`packages/verifier`](packages/verifier) | Score verification worker |
| [`packages/protocol`](packages/protocol) | Message and input formats shared by all packages |
| [`core`](core) | MAME patches, build scripts and score maps |
| [`deploy`](deploy) | Docker Compose, TURN and LiveKit configuration |
| [`e2e`](e2e) | Playwright browser tests |
| [`docs`](docs) | Design documents, contracts and tasks |
| `mame` | MAME source, as a Git submodule |

## Development

| Task | Command |
| --- | --- |
| Lint and check types | `pnpm lint && pnpm typecheck` |
| Run the unit tests | `pnpm test` |
| Test one package | `pnpm --filter @wma/web test` |
| Run the browser tests (needs cores and ROMs) | `pnpm --filter @wma/e2e test:e2e` |
| Run the stream and drop-out browser tests (no ROMs needed) | `pnpm --filter @wma/e2e test:stream`, `pnpm --filter @wma/e2e test:drop-out` |
| List ROMs missing from the catalogue | `pnpm onboard --list` |
| Check a game's ROM and online support | `pnpm onboard --check <driver>` |

CI runs lint, type checks and unit tests on every push and pull request. Work is organised as small
tasks, one branch each. Read [DEVELOPMENT.md](DEVELOPMENT.md) for the workflow and
[AGENTS.md](AGENTS.md) for the coding rules.

### Languages

The interface lives in [`packages/web/src/i18n/`](packages/web/src/i18n): `en.ts` holds the full key
set, and every other language is a dictionary file with exactly the same keys — a missing one is a
compile error, so `pnpm typecheck` is the translation gate. To add a language, write a new
dictionary file, register it in `DICTS` in [`index.ts`](packages/web/src/i18n/index.ts), and add its
code to `LOCALES` (and `LOCALE_LABELS`) in [`types.ts`](packages/web/src/i18n/types.ts). Per-game
names and genres sit next to the dictionary (`zhGames`, `jaGames`, ...); a game the locale does not
know keeps its English name.

## Documentation

| Topic | Document |
| --- | --- |
| Goals and overall design | [Overview](docs/00-overview.md) |
| WebAssembly build and MAME patches | [Emulation core](docs/02-emulation-core.md) |
| Lockstep, rollback and recovery | [Netplay protocol](docs/03-netplay-protocol.md) |
| Live viewing and stream play | [Spectating](docs/04-spectating.md) |
| Scores and anti-cheat | [Leaderboard and verifier](docs/05-leaderboard-verifier.md) |
| Services and hosting | [Backend and deployment](docs/06-backend-deploy.md) |
| ROM rules and security | [ROMs, licensing and security](docs/07-roms-licensing-security.md) |
| What comes next | [Roadmap and risks](docs/08-roadmap-risks.md) |
| Wire formats and database schema | [Contracts](docs/contracts) |

## Legal

Web MAME Arcade is an independent project. It is not affiliated with or endorsed by the MAME
project. MAME is a trademark of its respective owner and is distributed under its own licence.

This repository does not contain or distribute game ROMs. Only use ROMs you have the legal right to
use. Game titles belong to their respective owners.

A licence for this repository's own code has not been chosen yet.
