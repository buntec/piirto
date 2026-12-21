#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import type { Batch, Presence, Rectangle, Snapshot } from "./editor/model";

const usage = "Usage: node web/agent.ts NAME [--pause] [--session ID] [--label TEXT]";
const port = Number(process.env.PIIRTO_PORT ?? 8787);
const api = `http://127.0.0.1:${port}/api`;

function parseOptions() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        pause: { type: "boolean" },
        session: { type: "string" },
        label: { type: "string", default: "Public API" },
      },
    });
  } catch {
    throw new Error(usage);
  }
}

async function read(path: string) {
  const response = await fetch(api + path, { signal: AbortSignal.timeout(10000) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.message);
  return result;
}

async function selectedBox(name: string, session?: string) {
  const sessions: Pick<Presence, "actor" | "sessionId">[] = await read("/sessions");
  const matches = sessions.filter(
    (s) => s.actor.id === name && (session === undefined || session === s.sessionId),
  );
  if (!matches.length) throw new Error(`No matching session for ${name}. Open their board first.`);
  if (matches.length > 1) {
    throw new Error(
      `Several sessions for ${name}. Pass --session with one of ${matches.map((s) => s.sessionId).join(", ")}.`,
    );
  }
  const path = `/sessions/${encodeURIComponent(matches[0].sessionId)}/selection`;
  for (let attempt = 0; attempt < 5; attempt++) {
    const { selection, revision } = await read(path);
    const board: Snapshot = await read("/board");
    if (revision !== board.revision) continue;
    const box = board.objects.find((o) => o.id === selection[0]);
    if (selection.length !== 1 || box?.type !== "rectangle")
      throw new Error(`Select one rectangle as ${name} and run again.`);
    return { box, board };
  }
  throw new Error("Board kept changing during the read. Run again for a fresh selection.");
}

function makeCache(box: Rectangle, board: Snapshot): Rectangle {
  const size = { width: 160, height: 80 };
  const gap = 80;
  const x = box.position.x + box.size.width + gap;
  let y = box.position.y + box.size.height + gap;
  // Find the first free space below the box in the proposed column.
  const boxes = board.objects.filter((o) => o.type === "rectangle");
  for (const other of boxes.sort((a, b) => a.position.y - b.position.y)) {
    if (other.position.y >= y + size.height + gap) break;
    if (other.position.x < x + size.width && other.position.x + other.size.width > x)
      y = Math.max(y, other.position.y + other.size.height + gap);
  }
  return { type: "rectangle", id: crypto.randomUUID(), label: "Cache", position: { x, y }, size };
}

async function submit(body: string) {
  const endpoint = `${api}/batches?id=planner&kind=agent`;
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      signal: AbortSignal.timeout(10000),
    });
    return { ok: response.ok, result: await response.json() };
  } catch {
    throw new Error(
      `Outcome unknown. Retry the exact JSON printed above at ${endpoint} (see docs/demo.md).`,
    );
  }
}

// Quote literal values for the POSIX shell command printed after a conflict.
function quote(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function run() {
  const { values, positionals } = parseOptions();
  if (values.help) {
    console.log(usage);
    return;
  }
  const [name] = positionals;
  if (positionals.length !== 1 || !/^[A-Za-z0-9_.-]{1,64}$/.test(name)) throw new Error(usage);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("PIIRTO_PORT must be an integer between 1 and 65535.");

  const { box, board } = await selectedBox(name, values.session);
  const cache = makeCache(box, board);
  const batch: Batch = {
    requestId: crypto.randomUUID(),
    baseRevision: board.revision,
    operations: [
      { op: "patch", id: box.id, patch: { field: "label", value: values.label } },
      { op: "create", object: cache },
      {
        op: "create",
        object: {
          type: "arrow",
          id: crypto.randomUUID(),
          endpoints: { from: box.id, to: cache.id },
        },
      },
    ],
  };
  const body = JSON.stringify(batch);
  console.log(
    `At revision ${board.revision}, rename ${name}’s selection ${JSON.stringify(box.label)} to ${JSON.stringify(values.label)} and connect a new Cache.`,
  );
  console.log(body);
  if (values.pause) {
    const lines = createInterface({ input: process.stdin });
    console.log("Move or rename the box, then press Enter to submit. Ctrl-C cancels.");
    const first = await lines[Symbol.asyncIterator]().next();
    lines.close();
    if (first.done) throw new Error("Cancelled before submission.");
  }
  const { ok, result } = await submit(body);
  if (ok) {
    console.log("Accepted", result);
  } else if (result.code === "conflict") {
    console.error(
      `Conflict on ${JSON.stringify(result.objectId)} (${result.field ?? "object"}) at revision ${result.changedAt}. No edits applied.`,
    );
    try {
      const current: Snapshot = await read("/board");
      const target = current.objects.find((o) => o.id === box.id);
      const status =
        target?.type === "rectangle"
          ? `Current label ${JSON.stringify(target.label)}`
          : "Box deleted";
      console.error(`Read revision ${current.revision}. ${status}.`);
    } catch {
      console.error("Could not reread the board. Check the host before trying again.");
    }
    const args = ["--pause", `--label=${quote(values.label)}`];
    if (values.session) args.push(`--session=${quote(values.session)}`);
    if (name.startsWith("-")) args.push("--", name);
    else args.unshift(name);
    console.error(
      `Review the change. To reread the selection and prepare a new batch, run PIIRTO_PORT=${port} node web/agent.ts ${args.join(" ")}`,
    );
    process.exitCode = 2;
  } else throw new Error(result.message);
}

run().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
