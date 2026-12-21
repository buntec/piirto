#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";

const root = import.meta.dirname;
const port = Number(process.env.PIIRTO_PORT ?? 8787);
const ui = Number(process.env.PIIRTO_UI_PORT ?? 5173);
if (![port, ui].every((n) => Number.isInteger(n) && n > 0 && n <= 65535) || port === ui) {
  throw new Error("Choose distinct PIIRTO_PORT and PIIRTO_UI_PORT between 1 and 65535.");
}

execFileSync("npm", ["ci", "--no-audit"], { cwd: root, stdio: "inherit" });
process.env.VITE_PIIRTO_PORT = String(port);
const { build, preview } = await import("vite");
await build({ root, logLevel: "error" });
// Claim the allowed origin before enabling it on the host. Serve the built
// UI so restarting the demo doesn't trigger a dev-server reload in open tabs.
const server = await preview({
  root,
  preview: { host: "127.0.0.1", port: ui, strictPort: true },
});
const host = spawn("cargo", ["run", "--locked", "-p", "piirto-host"], {
  stdio: ["ignore", "pipe", "inherit"],
  env: { ...process.env, PIIRTO_PORT: String(port), PIIRTO_UI_PORT: String(ui) },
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
Agent  PIIRTO_PORT=${port} node web/agent.ts ada --pause
Press Ctrl-C to stop.`);
});
