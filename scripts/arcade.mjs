/**
 * Start the whole arcade with one command (T59):
 *
 *   pnpm arcade
 *
 * Starts PostgreSQL in Docker, prepares the database, then runs the API, the
 * relay and the web app until Ctrl+C. Set WMA_PG_URL to use a database of your
 * own; Docker is then not needed. Passwords and the shared secret are made up
 * once and kept in deploy/.env, which Git ignores.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const root = fileURLToPath(new URL("..", import.meta.url));
const envFile = `${root}deploy/.env`;
const secret = () => randomBytes(32).toString("hex");

function fail(message) {
  console.error(`\n${message}`);
  process.exit(1);
}

if (!existsSync(envFile)) {
  const example = readFileSync(`${root}deploy/.env.example`, "utf8");
  writeFileSync(envFile, example.replace(/=change-me.*$/gm, () => `=${secret()}`));
  console.log("Made deploy/.env with new passwords.");
}
if (!process.env.WMA_RELAY_SECRET && !parseEnv(readFileSync(envFile, "utf8")).WMA_RELAY_SECRET) {
  const text = readFileSync(envFile, "utf8").replace(/\n?$/, "\n");
  writeFileSync(
    envFile,
    `${text}\n# Shared by the API and the relay; a new value signs everyone out.\nWMA_RELAY_SECRET=${secret()}\n`,
  );
}
const settings = parseEnv(readFileSync(envFile, "utf8"));
const env = { ...process.env };
env.WMA_RELAY_SECRET ??= settings.WMA_RELAY_SECRET;

if (!env.WMA_PG_URL) {
  console.log("Starting the database...");
  const docker = spawnSync(
    "docker",
    ["compose", "-f", "deploy/docker-compose.yml", "up", "-d", "--wait", "postgres"],
    { cwd: root, stdio: "inherit" },
  );
  if (docker.error || docker.status !== 0) {
    fail("Could not start the database. Start Docker first, or set WMA_PG_URL to your own PostgreSQL.");
  }
  const user = settings.POSTGRES_USER ?? "wma";
  const password = encodeURIComponent(settings.POSTGRES_PASSWORD ?? "");
  env.WMA_PG_URL = `postgres://${user}:${password}@localhost:5432/${settings.POSTGRES_DB ?? "wma"}`;
}

for (const step of ["migrate", "seed"]) {
  const result = spawnSync(process.execPath, [`src/${step}-cli.ts`], {
    cwd: `${root}packages/api`,
    env,
    stdio: "inherit",
  });
  if (result.status !== 0) fail(`Preparing the database failed (${step}).`);
}

// Which code this is, for the match logs: a page that was not reloaded after an
// update reports the version it was loaded with (T80).
const git = spawnSync("git", ["describe", "--always", "--dirty"], { cwd: root, encoding: "utf8" });
const version = (git.status === 0 && git.stdout.trim()) || "unknown";
env.WMA_VERSION = version;
env.VITE_WMA_VERSION = version;
console.log(`Arcade version ${version}`);

// PORT would apply to the API and the relay at once.
delete env.PORT;
const services = [
  ["API", "packages/api", ["src/main.ts"]],
  ["relay", "packages/relay", ["src/main.ts"]],
  ["web app", "packages/web", [`${root}node_modules/vite/bin/vite.js`]],
];
let stopping = false;
const children = services.map(([name, dir, args]) => {
  const child = spawn(process.execPath, args, { cwd: root + dir, env, stdio: "inherit" });
  child.on("exit", () => {
    if (stopping) return;
    console.error(
      `\nThe ${name} stopped, so the arcade stops too. If its port is in use, close the older copy first.`,
    );
    stop(1);
  });
  return child;
});

function stop(code) {
  stopping = true;
  for (const child of children) child.kill();
  process.exitCode = code;
}
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));
console.log("\nThe arcade opens at http://localhost:5173 (Ctrl+C stops it).\n");
