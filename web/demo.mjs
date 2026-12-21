#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";

const root = import.meta.dirname;
const repo = dirname(root);
const port = Number(process.env.PIIRTO_PORT ?? 8787);
const ui = Number(process.env.PIIRTO_UI_PORT ?? 5173);
if (![port, ui].every((n) => Number.isInteger(n) && n > 0 && n <= 65535) || port === ui) {
  throw new Error("Choose distinct PIIRTO_PORT and PIIRTO_UI_PORT between 1 and 65535.");
}

execFileSync("npm", ["ci", "--include=dev", "--no-audit"], { cwd: root, stdio: "inherit" });
process.env.VITE_PIIRTO_PORT = String(port);
const { build, preview } = await import("vite");
// The bundle embeds this host's port. Keep it separate from other launches
// and from web/dist, which a normal production build can replace.
const outDir = mkdtempSync(join(tmpdir(), "piirto-ui-"));
process.once("exit", () => rmSync(outDir, { recursive: true, force: true }));
await build({ root, build: { outDir }, logLevel: "error" });
// Claim the allowed origin before enabling it on the host. Serve the built
// UI so restarting the demo doesn't trigger a dev-server reload in open tabs.
const server = await preview({
  root,
  build: { outDir },
  preview: { host: "127.0.0.1", port: ui, strictPort: true },
});
// Keep a relative data directory anchored to the caller when Cargo changes directory.
const env = { ...process.env, PIIRTO_PORT: String(port), PIIRTO_UI_PORT: String(ui) };
if (env.PIIRTO_DATA_DIR) env.PIIRTO_DATA_DIR = resolve(env.PIIRTO_DATA_DIR);
const host = spawn("cargo", ["run", "--locked", "-p", "piirto-host"], {
  cwd: repo,
  stdio: ["ignore", "pipe", "inherit"],
  env,
});
process.on("exit", () => host.kill());
process.on("SIGINT", () => host.kill());
process.on("SIGTERM", () => host.kill());
host.on("close", async (code) => {
  await server.close();
  process.exitCode = code ?? 0;
});
createInterface({ input: host.stdout }).once("line", (origin) => {
  console.log(`Host   ${origin}
Ada    http://127.0.0.1:${ui}/?id=ada
Bob    http://127.0.0.1:${ui}/?id=bob
Agent (from ${repo})  PIIRTO_PORT=${port} node web/agent.ts ada --pause
Press Ctrl-C to stop.`);
});
