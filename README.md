<div align="center">
  <img src="assets/logo.svg" alt="Web MAME Arcade — browser arcade with netplay, live spectating and verified leaderboards" width="680" />
</div>

<br/>

**Web MAME Arcade** lets players run MAME games in the browser and play them online together,
watched live by viewers, on top of a shared, cheat-proof leaderboard.

Each player runs MAME compiled to **WebAssembly** in their own browser. Players exchange *inputs*
—not video—peer-to-peer over WebRTC data channels, running the emulation in deterministic
**lockstep** (with bounded **rollback** for selected titles). Viewers run the same core and
replay the same input stream a few seconds behind live. An Ubuntu server relays inputs, stores
the data, and **re-verifies every leaderboard score** by replaying the match's input log in
headless native MAME built from the same commit. No score is ever accepted from a client.

## Highlights

- **In-browser emulation** — MAME compiled to WebAssembly; a ROM zip is mounted into the core's
  filesystem and run entirely client-side.
- **Online netplay (2–4 players)** — delay-based lockstep over an unordered, lossy-tolerant WebRTC
  data channel, with input delay, redundancy, desync detection and recovery; optional bounded
  rollback to keep input responsiveness low.
- **Live spectating** — viewers replay the recorded input stream from the relay (2–5 s behind),
  with an optional LiveKit video fallback.
- **Cheat-proof leaderboard** — every score is replayed and verified by the server in native MAME
  before it is written; inhuman/recorded input patterns are flagged for review.
- **Replays** — watch any match from the start using the stored input log.
- **Determinism-first** — the same core build, ROM, DIP settings and per-frame inputs always
  produce identical results on every peer, which is what makes netplay and verification possible.

## Architecture

The system uses a hybrid architecture: client-side WASM emulation for players, input-stream
replay for viewers, and a server that relays, stores and verifies.

```mermaid
flowchart TB
  P1[Player 1 browser<br/>MAME WASM + netplay] <-->|P2P inputs, WebRTC| P2[Player 2 browser<br/>MAME WASM + netplay]
  P1 -->|inputs + live scores, WS| R
  P2 -->|inputs + live scores, WS| R
  R -->|input stream| V[Viewer browser<br/>same WASM core, 2-5 s late]
  subgraph S[Ubuntu 24.04 server, Docker]
    N[Nginx: pages, cores, signed ROM URLs]
    A[API: accounts, rooms, boards]
    R[Room relay: signalling, input log, fan-out, chat]
    T[coturn: STUN/TURN]
    L[LiveKit SFU: optional video]
    PG[(PostgreSQL)]
    RD[(Redis: rooms, pub/sub, boards, jobs)]
    VW[Verifier workers: headless native MAME]
    A --> PG
    R --> RD
    RD --> VW
    VW --> PG
  end
```

**How netplay works.** On `game.start` the host pins every peer to a frozen boot state, then the
peers step in lockstep with a fixed input delay. Inputs are sent with small redundancy; a periodic
state hash detects desync, and recovery restores a peer from a snapshot. For games that meet a CPU
budget, a bounded rollback window is enabled so a late input does not stall the match.

**How the leaderboard is verified.** The relay records an append-only input log for each match
(core/ROM hash, DIP settings, start state, per-frame inputs, end scores). On `game.end` the log is
stored and a verification job is queued. A verifier worker replays the log in headless native MAME
built from the same commit and only writes to the leaderboard if the replayed score matches.

## Supported games

The catalogue is defined in `packages/web/public/games.json`. Each entry records the driver, the
pinned core version and MAME commit, the ROM hash, and the netplay mode.

| Driver   | Title         | Netplay mode      | Max players | ROM licensed |
| -------- | ------------- | ----------------- | :---------: | :----------: |
| `gridlee`  | Gridlee       | lockstep          | 2 | yes |
| `twinbee`  | TwinBee       | lockstep          | 2 | no  |
| `raiden`   | Raiden        | rollback (window 8) | 2 | no |
| `raiden2`  | Raiden II     | lockstep          | 2 | no  |
| `twincobr` | Twin Cobra    | none (solo)       | 2 | no  |
| `commando` | Commando      | lockstep          | 2 | no  |
| `jackal`   | Jackal        | lockstep          | 2 | no  |
| `rygar`    | Rygar         | lockstep          | 2 | no  |
| `tankfrce` | Tank Force    | lockstep          | 2 | no  |
| `gwar`     | Guerrilla War | none (solo)       | 2 | no  |
| `geminij`  | Gemini Wing   | lockstep          | 2 | no  |
| `tigerh`   | Tiger-Heli    | lockstep          | 2 | no  |

`netplayMode` is `lockstep` by default and may only fall back to `none` on recorded evidence (MAME
reports `savestate="unsupported"`, or the save-integrity gate fails). New games are added via the
repeatable intake runbook — see [`core/onboard-game.mjs`](core/onboard-game.mjs) and
`docs/tasks/README.md` (T51).

## Repository layout

| Path                  | Contents |
| --------------------- | -------- |
| `mame/`               | MAME git submodule (our fork). Upstream files are never edited except through `core/patches/`. |
| `core/`               | Netplay C++ patches (`core/patches/`), WASM + native build scripts, `verify.lua`, pinned versions, scoremap discovery. |
| `packages/protocol/`  | Shared TypeScript types and encoders for input packets and WebSocket messages — the single source of truth. |
| `web/`                | Frontend (TypeScript, Vite): WASM core wrapper, input layer, netplay loop, viewer, lobby and leaderboard UI. |
| `relay/`              | Room relay (Node 24, uWebSockets.js): signalling, input log, spectator fan-out, chat, live scores. |
| `api/`                | REST API (Node 24, Fastify): accounts, catalogue, rooms, leaderboards. |
| `verifier/`           | Worker that pulls jobs from Redis and runs headless native MAME to verify scores. |
| `deploy/`             | Docker Compose, Nginx, coturn and LiveKit configuration for Ubuntu 24.04. |
| `docs/`               | Design documents and the wire/DB contracts. Read only what a task needs. |
| `e2e/`                | Playwright netplay harness: two-tab lockstep, save-integrity and boot gates, network profiles. |
| `assets/`             | Project assets (logo). |

## Pinned versions

Version drift is the most common cause of desyncs, so the toolchain and the MAME commit are pinned
and cross-checked. The machine-readable source of truth is [`core/versions.json`](core/versions.json).

| Component      | Version |
| -------------- | ------- |
| Node.js        | `24` |
| emsdk / Emscripten | `6.0.2` |
| MAME commit    | `b67e5bcb0b895c0e451e342068b6651af1307d0d` (upstream `mamedev/mame`) |

## Getting started

### Prerequisites

- **Node.js 24** (see `.nvmrc`) and **pnpm 11.5.2**.
- **Docker** and **Docker Compose** (for the local infrastructure services).
- To build cores from source: **emsdk 6.0.2** (WASM) and the MAME host build dependencies,
  including Qt6's `qmake6`/`moc` (native).

### Install and verify

```sh
git clone --recurse-submodules <repo-url> web-mame-arcade
cd web-mame-arcade
git submodule update --init mame   # if the submodule was not checked out at clone time

pnpm install
pnpm lint && pnpm typecheck && pnpm test
```

### ROMs

ROMs are **never committed**. Place the ROM zips in the gitignored `roms/` directory. For
development and CI, use free ROMs from <https://mamedev.org/roms>; keep any other ROMs local. Each
catalogue entry's `romHash` must match the SHA-256 of the zip.

### Build a core (optional)

Prebuilt cores are served from `/static/cores/`. To rebuild one:

```sh
core/build-wasm.sh <driver>      # WASM core for the browser (slow)
core/build-native.sh <driver>    # native core for the verifier (prints the binary sha256)
```

### Local services and frontend

```sh
# Infrastructure (PostgreSQL, coturn, LiveKit) for local development.
docker compose -f deploy/docker-compose.yml up -d

# Apply the database schema and seed the catalogue.
pnpm --filter @wma/api migrate
pnpm --filter @wma/api seed

# Frontend dev server (Vite) with COOP/COEP for WASM threads.
pnpm --filter @wma/web dev
```

Other services run with `pnpm --filter @wma/<pkg> start` (relay, api, verifier).

## Commands

| Task | Command |
| ---- | ------- |
| Install dependencies | `pnpm install` |
| Run all tests | `pnpm test` |
| Run one package's tests | `pnpm --filter <pkg> test` |
| Lint and typecheck | `pnpm lint && pnpm typecheck` |
| List ROMs without a catalogue entry | `pnpm onboard --list` |
| Check a driver (ROM audit + netplay flag) | `pnpm onboard --check <driver>` |
| Build a WASM core | `core/build-wasm.sh <driver>` |
| Build a native core | `core/build-native.sh <driver>` |
| Start the local stack | `docker compose -f deploy/docker-compose.yml up` |

## Testing and CI

- **Unit/integration** — `pnpm test` runs each package's Vitest suite plus the `core/test` Node
  test files (version pins, patch guards, ROM audit).
- **E2E netplay** — a Playwright harness opens two (or three) browser tabs, runs a scripted input
  file and asserts the cores reach identical state hashes; network conditions are simulated with
  `tc netem` (e.g. `100ms 1%`). See `e2e/`.
- **Golden replays** — netplay and verifier changes require a golden-replay test: a short input log
  plus the expected final RAM hash and score, run against both the WASM core and the native
  verifier.
- **CI** — `.github/workflows/ci.yml` runs `pnpm lint`, `pnpm typecheck` and `pnpm test` on every
  push and pull request.

## Documentation

The design lives in `docs/`, one topic per file, so a task loads only what it needs:

- `docs/00-overview.md` — goals, chosen architecture, diagram.
- `docs/01-mame-source-notes.md` — findings in the MAME source.
- `docs/02-emulation-core.md` — WASM build and the netplay patch.
- `docs/03-netplay-protocol.md` — the netplay protocol.
- `docs/04-spectating.md` — spectating and streaming.
- `docs/05-leaderboard-verifier.md` — leaderboard and verifier.
- `docs/06-backend-deploy.md` — backend services and deployment.
- `docs/07-roms-licensing-security.md` — ROMs, licensing and security.
- `docs/08-roadmap-risks.md` — roadmap and risks.

**Contracts** are the single source of truth for wire formats and the database schema and must stay
in sync with the code: `docs/contracts/input-packet.md`, `docs/contracts/ws-messages.md`,
`docs/contracts/input-log.md`, `docs/contracts/scoremap.md`, `docs/contracts/core-version.md` and
`docs/contracts/db-schema.sql`.

## Development workflow

The project is developed task by task from [`docs/tasks/README.md`](docs/tasks/README.md):
one task = one branch (`task/<id>`) = one focused commit series, with a plan first and a review
after. See [`DEVELOPMENT.md`](DEVELOPMENT.md) for the per-task loop and [`AGENTS.md`](AGENTS.md)
for the rules and pointers the AI agents follow.

## Legal

This project does **not** distribute game ROMs. Place ROM zips you have the legal right to use in
the gitignored `roms/` directory; free ROMs from <https://mamedev.org/roms> are recommended for
development and CI. The `mame/` submodule is the upstream MAME project under its own license — see
`mame/LICENSE`. A `LICENSE` covering this repository's own code will be added.
