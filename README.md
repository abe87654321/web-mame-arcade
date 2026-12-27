<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
  <img src="assets/logo.svg" alt="Web MAME Arcade" width="520">
</picture>

<br>

**Arcade games in the browser, played together online.**

[![CI](https://github.com/abe87654321/web-mame-arcade/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/abe87654321/web-mame-arcade/actions/workflows/ci.yml)

[Getting started](#getting-started) ·
[Supported games](#supported-games) ·
[Architecture](#architecture) ·
[Documentation](#documentation)

</div>

Web MAME Arcade runs [MAME](https://www.mamedev.org/), compiled to WebAssembly, in each player's
browser. Players in a room exchange button inputs instead of video, so every browser computes the
same game. Viewers follow a match by replaying those same inputs a few seconds later.

## Features

- **Play in the browser.** The emulator and the game run on the player's own machine, with keyboard
  and gamepad support and remappable controls.
- **Play online.** Inputs travel directly between browsers over WebRTC. Matches run in lockstep, or
  with rollback on selected games, and recover from a detected desync.
- **Watch live.** Viewers replay the match from the relay's input stream. The host can also share
  video through LiveKit.
- **Watch again.** Every online match is recorded as a small input log that can be replayed from the
  start.
- **Verified scores (in development).** The server will replay each match in native MAME before a
  score reaches the leaderboard.

## Project status

The project is under active development and has no production release yet.

| Area | Status |
| --- | --- |
| Solo play, online play, spectating and replays | Implemented |
| Accounts, game catalogue and leaderboard API | Implemented |
| Score verification | In progress: the native replay step does not work yet (T48) |
| Production deployment | Planned (T42) |

Task numbers refer to the [task list](docs/tasks/README.md).

## Supported games

| Game | Driver | Online play |
| --- | --- | --- |
| Commando | `commando` | Lockstep |
| Gemini Wing | `geminij` | Lockstep |
| Gridlee | `gridlee` | Lockstep |
| Guerrilla War | `gwar` | Solo only |
| Jackal | `jackal` | Lockstep |
| Raiden | `raiden` | Rollback |
| Raiden II | `raiden2` | Lockstep |
| Rygar | `rygar` | Lockstep |
| Tank Force | `tankfrce` | Lockstep |
| Tiger-Heli | `tigerh` | Lockstep |
| Twin Cobra | `twincobr` | Solo only |
| TwinBee | `twinbee` | Lockstep |

Online matches are for two players. Gridlee is the only game here whose ROM is free to download, so
it is the best one to start with. The catalogue lives in
[`packages/web/public/games.json`](packages/web/public/games.json).

## Getting started

The repository contains no ROMs and no prebuilt emulator cores, so you build a core before the first
game will run.

### Requirements

- Node.js 24 and pnpm 11.5.2
- emsdk 6.0.2, to build the WebAssembly cores
- Docker with Docker Compose, for online play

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

### 4. Play

```sh
pnpm --filter @wma/web dev
```

Open <http://localhost:5173> and choose Gridlee.

### Play online locally

Online play also needs the database, the API and the relay. The API and the relay must share the same
secret.

```sh
cp deploy/.env.example deploy/.env    # then change the passwords and secrets
docker compose -f deploy/docker-compose.yml up -d postgres

export WMA_PG_URL=postgres://wma:<POSTGRES_PASSWORD>@localhost:5432/wma
export WMA_RELAY_SECRET=<a long random string>

pnpm --filter @wma/api migrate
pnpm --filter @wma/api seed
pnpm --filter @wma/api start          # http://localhost:8080
```

In a second terminal, set the same `WMA_RELAY_SECRET` and start the relay:

```sh
pnpm --filter @wma/relay start        # ws://localhost:8787/ws
```

Register one account per player, with a password of at least 8 characters. Each response contains a `token`:

```sh
curl -X POST http://localhost:8080/api/auth/register \
  -H 'content-type: application/json' \
  -d '{"name":"player1","password":"<password>"}'
```

With the web app running, open the same room in two browser windows, each with its own token:

```text
http://localhost:5173/?token=<token>#/game/gridlee/room/demo
```

## Architecture

```mermaid
flowchart LR
  P1["Player 1<br/>MAME in WebAssembly"] <-->|"inputs, WebRTC"| P2["Player 2<br/>MAME in WebAssembly"]
  P1 -->|"inputs, WebSocket"| R["Relay"]
  P2 -->|"inputs, WebSocket"| R
  R -->|"input stream"| V["Viewers<br/>MAME in WebAssembly"]
  R -->|"input log"| W["Verifier<br/>native MAME"]
  W -->|"verified scores"| DB[("PostgreSQL")]
  A["API"] <--> DB
```

This is the target design. The path from the relay through the verifier is still in progress.

- **Determinism** makes it work. The same core, ROM, settings and inputs must always give the same
  result, so the MAME commit and toolchain are pinned in
  [`core/versions.json`](core/versions.json).
- **Online play** starts every browser from the same state. Regular state hashes detect a desync, and
  a snapshot from the host repairs it.
- **Verification** never trusts a score sent by a browser. It replays the match's input log instead.

### Repository layout

| Path | Contents |
| --- | --- |
| [`packages/web`](packages/web) | Browser app: emulator wrapper, controls, online play, viewer and replays |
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
| List ROMs missing from the catalogue | `pnpm onboard --list` |
| Check a game's ROM and online support | `pnpm onboard --check <driver>` |

CI runs lint, type checks and unit tests on every push and pull request. Work is organised as small
tasks, one branch each. Read [DEVELOPMENT.md](DEVELOPMENT.md) for the workflow and
[AGENTS.md](AGENTS.md) for the coding rules.

## Documentation

| Topic | Document |
| --- | --- |
| Goals and overall design | [Overview](docs/00-overview.md) |
| WebAssembly build and MAME patches | [Emulation core](docs/02-emulation-core.md) |
| Lockstep, rollback and recovery | [Netplay protocol](docs/03-netplay-protocol.md) |
| Live viewing | [Spectating](docs/04-spectating.md) |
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
