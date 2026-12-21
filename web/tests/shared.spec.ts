import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test as base, expect, type Page, type Route } from "@playwright/test";
import type { Batch, Snapshot } from "../editor";
import type { View } from "../session";

async function start(dir: string, ui: string, port = "0") {
  const child = spawn("cargo", ["run", "--quiet", "--locked", "-p", "piirto-host"], {
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, PIIRTO_DATA_DIR: dir, PIIRTO_UI_PORT: ui, PIIRTO_PORT: port },
  });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  const { value: origin } = await lines[Symbol.asyncIterator]().next();
  if (!origin) throw new Error("Host exited before publishing its origin");
  return {
    origin: String(origin),
    port: new URL(origin).port,
    async stop() {
      child.kill();
      await closed;
    },
  };
}

type Host = Awaited<ReturnType<typeof start>> & { restart: () => Promise<void> };
const test = base.extend<{ host: Host }>({
  host: [
    async ({ baseURL }, use) => {
      const dir = await mkdtemp(join(tmpdir(), "piirto-"));
      const ui = new URL(String(baseURL)).port;
      let host = await start(dir, ui);
      try {
        await use({
          ...host,
          stop: () => host.stop(),
          async restart() {
            await host.stop();
            host = await start(dir, ui, host.port);
          },
        });
      } finally {
        await host.stop();
        await rm(dir, { recursive: true, force: true });
      }
    },
    { timeout: 120_000 }, // Includes a cold Cargo build.
  ],
});

function agent(host: Pick<Host, "port">, ...args: string[]) {
  const child = spawn(process.execPath, ["agent.ts", "ada", ...args], {
    env: { ...process.env, PIIRTO_PORT: host.port },
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  const done = once(child, "close").then(([code]) => ({ code, output }));
  return {
    done,
    async pause() {
      await expect.poll(() => output).toContain("press Enter");
      return JSON.parse(output.split("\n").find((line) => line.startsWith("{")) ?? "") as Batch;
    },
    submit() {
      child.stdin.end("\n");
      return done;
    },
  };
}

const url = (host: Host, id = "ada") => `/?id=${id}&port=${host.port}`;
const tool = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const canvas = (page: Page) => page.getByRole("application", { name: "Board" });
const label = (page: Page) => page.getByLabel("Rectangle label");
const roster = (page: Page) => page.getByRole("list", { name: "Participants" });

async function add(page: Page, name: string, x = 220) {
  await tool(page, "Rectangle").click();
  await canvas(page).click({ position: { x, y: 200 } });
  await label(page).fill(name);
  await label(page).press("Enter");
  await expect(canvas(page).getByText(name, { exact: true })).toBeVisible();
}

async function pair(ada: Page, host: Host) {
  await ada.goto(url(host));
  const popup = ada.context().waitForEvent("page");
  await ada.getByRole("link", { name: "Open as bob" }).click();
  const bob = await popup;
  await expect(roster(ada)).toContainText("bob");
  await expect(roster(bob)).toContainText("ada");
  await add(ada, "API");
  await expect(bob.locator("[data-id] text")).toHaveText("ada");
  return bob;
}

const camera = (page: Page) => canvas(page).locator(":scope > g");

async function sessionId(page: Page) {
  const id = await roster(page).getByText("(you)").getAttribute("title");
  if (!id) throw new Error("Missing live session");
  return id;
}

async function expectDiagram(page: Page, api: string, name: string, revision: number) {
  await expect(page.getByText(`Rev ${revision}`, { exact: true })).toBeVisible();
  await expect(canvas(page).locator("[data-id]")).toHaveCount(5);
  await expect(page.locator(`[data-id="${api}"] foreignObject`)).toHaveText(name);
  // Read board coordinates before the camera transform. Compare exact values
  // across sessions, rounding only for the expected mouse coordinates because
  // the canvas can start a fraction of a pixel below the header.
  const geometry = await canvas(page)
    .locator("[data-id]")
    .evaluateAll((groups) =>
      Object.fromEntries(
        groups.map((group) => {
          const rect = group.querySelector("rect");
          if (rect) {
            const { e, f } = (group as SVGGElement).transform.baseVal.getItem(0).matrix;
            return [
              group.getAttribute("aria-label"),
              [e, f, rect.width.baseVal.value, rect.height.baseVal.value],
            ];
          }
          const path = group.querySelector<SVGPathElement>("path[marker-end]");
          if (!path) throw new Error("Missing visible connector");
          const start = path.getPointAtLength(0);
          const end = path.getPointAtLength(path.getTotalLength());
          return [group.getAttribute("aria-label"), [start.x, start.y, end.x, end.y]];
        }),
      ),
    );
  // Bob dragged the API 40 units right. Both lines now start at its
  // boundary and end at the appropriate edge of their destination.
  const expected = {
    [name]: [180, 160, 160, 80],
    Database: [500, 160, 160, 80],
    Cache: [380, 320, 160, 80],
    [`Arrow from ${name} to Database`]: [340, 200, 500, 200],
    [`Arrow from ${name} to Cache`]: [310, 240, 410, 320],
  };
  for (const [key, points] of Object.entries(expected))
    expect(geometry[key]?.map(Math.round), key).toEqual(points);
  return geometry;
}

test("two people and an agent share one durable diagram", async ({
  page: ada,
  browser,
  host,
  request,
}) => {
  const read = async (path: string) => {
    const response = await request.get(`${host.origin}/api/${path}`);
    expect(response.ok()).toBeTruthy();
    return response.json();
  };
  const selection = (id: string) => read(`sessions/${id}/selection`);
  const expectGone = async (id: string) => {
    // The replacement socket can join before the old one finishes closing.
    await expect(async () => {
      const response = await request.get(`${host.origin}/api/sessions/${id}/selection`);
      expect(response.status()).toBe(404);
      expect(await response.json()).toMatchObject({ code: "unknownSession" });
    }).toPass({ timeout: 5000 });
  };
  expect(await read("board")).toEqual({ version: 1, revision: 0, objects: [] });
  // Give Bob an independent context and put him first in the roster.
  // The agent must resolve Ada and her selection even when neither is first.
  const bob = await browser.newPage();
  // Cut the socket before Bob receives his competing rename. The open tab
  // must advance from revision 5 using the next hello, without a page reload.
  await bob.routeWebSocket(/\/api\/live\?/, (client) => {
    const server = client.connectToServer();
    server.onMessage(async (message) => {
      const frame = JSON.parse(String(message));
      if (frame.type === "board" && frame.snapshot.revision === 6) {
        await Promise.all([client.close(), server.close()]);
      } else client.send(message);
    });
  });
  await bob.goto(url(host, "bob"));
  await expect(bob.getByText("Live", { exact: true })).toBeVisible();
  await ada.goto(url(host));
  await expect(roster(ada)).toContainText("bob");
  await expect(roster(bob)).toContainText("ada");
  const adaSession = await sessionId(ada);
  const bobSession = await sessionId(bob);
  // Verify both browsers reached the isolated host before drawing anything.
  expect(await read("sessions")).toEqual([
    { sessionId: bobSession, actor: { id: "bob", kind: "human" } },
    { sessionId: adaSession, actor: { id: "ada", kind: "human" } },
  ]);

  const api = await test.step("Ada and Bob select different rectangles", async () => {
    await add(ada, "Database", 580);
    await add(ada, "API");
    await tool(ada, "Arrow").click();
    await canvas(ada).getByText("API").click();
    await canvas(ada).getByText("Database").click();
    await expect(ada.getByText("Rev 3")).toBeVisible();
    await expect(bob.getByLabel("Arrow from API to Database")).toBeAttached();
    await canvas(ada).getByText("API").click();
    await expect(bob.locator('[aria-label="API"] text')).toHaveText("ada");
    await expect(canvas(bob).locator("text")).toHaveCount(2); // cursor and selection
    await canvas(bob).getByText("Database").click();
    await expect(ada.locator('[aria-label="Database"] text')).toHaveText("bob");
    const api = await ada.getByLabel("API", { exact: true }).getAttribute("data-id");
    if (!api) throw new Error("Missing API rectangle");
    expect(await selection(adaSession)).toMatchObject({ selection: [api], revision: 3 });
    return api;
  });

  const home = "translate(0 0) scale(1)";
  const adaView = await test.step("Ada zooms and pans independently", async () => {
    await tool(ada, "Zoom in").click();
    await expect(tool(ada, "Reset view, 125%")).toBeVisible();
    const zoomed = await camera(ada).getAttribute("transform");
    await tool(ada, "Pan").click();
    await canvas(ada).dragTo(canvas(ada), {
      sourcePosition: { x: 700, y: 400 },
      targetPosition: { x: 780, y: 440 },
    });
    await tool(ada, "Select").click();
    await expect(camera(ada)).not.toHaveAttribute("transform", String(zoomed));
    const adaView = await camera(ada).getAttribute("transform");
    if (!adaView) throw new Error("Missing camera");
    await expect(camera(bob)).toHaveAttribute("transform", home);
    return adaView;
  });

  const batch = await test.step("Bob drags the API while the agent plans its rename", async () => {
    const planner = agent(host, "--pause");
    const batch = await planner.pause();
    expect(batch.baseRevision).toBe(3);
    expect(batch.operations[0]).toMatchObject({ op: "patch", id: api });
    await canvas(bob).dragTo(canvas(bob), {
      sourcePosition: { x: 220, y: 200 },
      targetPosition: { x: 260, y: 200 },
    });
    await expect(ada.getByText("Rev 4")).toBeVisible();
    const accepted = await planner.submit();
    expect(accepted.code, accepted.output).toBe(0);
    const merged = await expectDiagram(ada, api, "Public API", 5);
    expect(await expectDiagram(bob, api, "Public API", 5)).toEqual(merged);
    for (const page of [ada, bob]) {
      await expect(page.getByText("Agent · planner")).toBeVisible();
    }
    await expect(camera(ada)).toHaveAttribute("transform", adaView);
    await expect(camera(bob)).toHaveAttribute("transform", home);
    await ada.setViewportSize({ width: 360, height: 640 });
    await expect(roster(ada).getByText("bob")).toBeInViewport({ ratio: 1 });
    await expect(ada.getByText("Agent · planner")).toBeInViewport({ ratio: 1 });
    return batch;
  });

  const durable =
    await test.step("Bob wins a label conflict without adding a second cache", async () => {
      const before: Snapshot = await read("board");
      expect(before.revision).toBe(5);
      expect(before.objects).toHaveLength(5);
      const competing = agent(host, "--pause", "--label", "Gateway");
      const stale = await competing.pause();
      expect(stale.baseRevision).toBe(5);
      expect(stale.operations).toHaveLength(3);
      await canvas(bob).getByText("Public API").dblclick();
      await label(bob).fill("Private API");
      await label(bob).press("Enter");
      await expect(ada.getByText("Rev 6")).toBeVisible();
      const conflict = await competing.submit();
      expect(conflict.code, conflict.output).toBe(2);
      expect(conflict.output).toContain(`Conflict on "${api}" (label) at revision 6`);
      expect(conflict.output).toContain('Current label "Private API"');
      const durable = {
        ...before,
        revision: 6,
        objects: before.objects.map((o) => (o.id === api ? { ...o, label: "Private API" } : o)),
      };
      expect(await read("board")).toEqual(durable);
      return durable;
    });

  async function replay() {
    const response = await request.post(`${host.origin}/api/batches?id=planner&kind=agent`, {
      data: batch,
    });
    expect(response.status()).toBe(200);
    expect(await response.json()).toEqual({
      replayed: true,
      change: { revision: 5, requestId: batch.requestId, actor: { kind: "agent", id: "planner" } },
    });
    expect(await read("board")).toEqual(durable);
  }
  await replay();
  const final = await expectDiagram(ada, api, "Private API", 6);
  const reconnected = await test.step("Bob recovers the missed rename on reconnect", async () => {
    expect(await expectDiagram(bob, api, "Private API", 6)).toEqual(final);
    await expect(tool(bob, "Rectangle")).toBeEnabled();
    const current = await sessionId(bob);
    expect(current).not.toBe(bobSession);
    await expectGone(bobSession);
    await expect.poll(() => selection(current)).toMatchObject({ selection: [api], revision: 6 });
    return current;
  });

  const rejoined = await test.step("Bob leaves and rejoins without his old selection", async () => {
    await expect(ada.locator(`[data-id="${api}"] text`)).toHaveText("bob");
    await bob.goto("about:blank");
    await expect(roster(ada)).not.toContainText("bob");
    await expect(canvas(ada).locator("text")).toHaveCount(0);
    await expectGone(reconnected);
    await bob.goto(url(host, "bob"));
    expect(await expectDiagram(bob, api, "Private API", 6)).toEqual(final);
    const rejoined = await sessionId(bob);
    expect(rejoined).not.toBe(reconnected);
    expect(await selection(rejoined)).toMatchObject({ selection: [], revision: 6 });
    await canvas(bob).getByText("Database").click();
    await expect(ada.locator('[aria-label="Database"] text')).toHaveText("bob");
    return rejoined;
  });

  await test.step("Only the surviving tab republishes its selection after restart", async () => {
    await host.stop();
    await expect(ada.getByText(/Reconnecting/)).toBeVisible();
    await expect(canvas(ada).locator("text")).toHaveCount(0);
    await bob.close();
    await host.restart();
    await expect(ada.getByText("Live", { exact: true })).toBeVisible({ timeout: 15000 });
    expect(await expectDiagram(ada, api, "Private API", 6)).toEqual(final);
    await expect(ada.getByText("by bob")).toBeVisible();
    await expect(camera(ada)).toHaveAttribute("transform", adaView);
    await expect(roster(ada).locator("li")).toHaveCount(1);
    await expectGone(adaSession);
    await expectGone(rejoined);
    const restored = await sessionId(ada);
    expect(await read("sessions")).toEqual([
      { sessionId: restored, actor: { id: "ada", kind: "human" } },
    ]);
    await expect.poll(() => selection(restored)).toMatchObject({ selection: [api], revision: 6 });
    await replay();
  });

  await ada.reload();
  expect(await expectDiagram(ada, api, "Private API", 6)).toEqual(final);
  await expect(camera(ada)).toHaveAttribute("transform", home);
  expect(await selection(await sessionId(ada))).toMatchObject({ selection: [], revision: 6 });
});

test("a competing rename rejects both the script and an older human draft atomically", async ({
  page: ada,
  host,
  request,
}) => {
  const bob = await pair(ada, host);
  const planner = agent(host, "--pause", "--label", "External Gateway");
  await planner.pause();
  await canvas(ada).getByText("API").dblclick();
  await label(ada).fill("Gateway");
  await canvas(bob).getByText("API").dblclick();
  await label(bob).fill("Private API");
  await label(bob).press("Enter");
  await expect(ada.getByText("Rev 2")).toBeVisible();
  const result = await planner.submit();
  expect(result.code, result.output).toBe(2);
  expect(result.output).toContain("(label) at revision 2");
  expect(result.output).toContain('Current label "Private API"');
  expect(result.output).toContain("node web/agent.ts ada --pause --label='External Gateway'");
  await label(ada).press("Enter");
  await expect(ada.getByRole("alert")).toHaveText(
    /Conflict.*label.*revision 2.*Private API.*Gateway/,
  );
  const snapshot = await (await request.get(`${host.origin}/api/board`)).json();
  expect(snapshot.revision).toBe(2);
  expect(snapshot.objects).toHaveLength(1);
  expect(snapshot.objects[0].label).toBe("Private API");
  await tool(ada, "Dismiss").click();
  const fresh = await agent(host, "--label", "Reviewed API").done;
  expect(fresh.code, fresh.output).toBe(0);
  await expect(ada.getByLabel("Arrow from Reviewed API to Cache")).toBeAttached();
  await expect(bob.getByText("Rev 3")).toBeVisible();
});

for (const [key, action] of [
  ["ArrowRight", "move"],
  ["Delete", "deletion"],
]) {
  test(`a delayed move reports Bob's ${action} without showing a label`, async ({
    page: ada,
    host,
  }) => {
    const bob = await pair(ada, host);
    let held: Route | undefined;
    await ada.route("**/api/batches?*", (route) => {
      held = route;
    });
    await canvas(ada).press("ArrowLeft");
    await expect.poll(() => !!held).toBe(true);
    await canvas(bob).getByText("API").click();
    await bob.keyboard.press(key);
    await expect(ada.getByText("Rev 2")).toBeVisible();
    await held?.continue();
    const alert = ada.getByRole("alert");
    await expect(alert).toContainText(key === "Delete" ? "deleted" : "position changed");
    await expect(alert).toContainText("revision 2");
    await expect(alert).not.toContainText("Current label");
  });
}

test("the session protects pending and rejected edits independently of the editor", async ({
  page,
  host,
}) => {
  await page.goto("/");
  const tracked = await page.evaluate(async (port) => {
    const path = "/session.ts";
    const { connect }: typeof import("../session") = await import(path);
    let onChange: ((next: View) => void) | undefined;
    let view: View = { others: [] };
    const session = connect("ada", port, (next) => {
      view = next;
      onChange?.(view);
    });
    function waitFor(condition: (next: View) => boolean) {
      return new Promise<void>((resolve) => {
        onChange = (next) => {
          if (condition(next)) resolve();
        };
      });
    }
    await waitFor((v) => !!v.sessionId);
    const first = { requestId: "first", baseRevision: 0, operations: [] };
    const other = { ...first, requestId: "other" };
    session.edit(first); // The host will reject an empty batch.
    session.edit(other);
    const pending = view.pending?.requestId;
    await waitFor((v) => !!v.rejected);
    session.edit(other);
    session.close();
    const saved = JSON.parse(sessionStorage.getItem(`piirto:127.0.0.1:${port}:ada`) ?? "{}");
    return [pending, view.rejected?.batch.requestId, saved.rejected?.batch.requestId];
  }, Number(host.port));
  expect(tracked).toEqual(["first", "first", "first"]);
});

test("agent help, invalid flags and invalid ports produce concise guidance", async () => {
  const help = await agent({ port: "8787" }, "--help").done;
  expect(help.code).toBe(0);
  expect(help.output).toContain("Usage");
  const unknown = await agent({ port: "8787" }, "--typo").done;
  expect(unknown.code).toBe(1);
  expect(unknown.output).toContain("Usage");
  expect(unknown.output).not.toContain("node:internal");
  for (const port of ["0", "abc", "1.5", "65536"]) {
    const invalid = await agent({ port }).done;
    expect(invalid.code).toBe(1);
    expect(invalid.output).toContain("PIIRTO_PORT");
  }
});

test("the agent requires a unique participant and a selected box", async ({ page, host }) => {
  await page.goto(url(host));
  await expect(tool(page, "Rectangle")).toBeEnabled();
  expect((await agent(host).done).output).toContain("Select one rectangle");
  const other = await page.context().newPage();
  await other.goto(url(host));
  await expect(roster(page).locator("li")).toHaveCount(2);
  expect((await agent(host).done).output).toContain("Several sessions");
  await add(page, "Server");
  await expect(other.locator("[data-id] text")).toHaveText("ada");
  const sessionId = await roster(page).locator("li").first().getAttribute("title");
  const result = await agent(host, "--session", String(sessionId)).done;
  expect(result.code, result.output).toBe(0);
  await expect(other.getByLabel("Arrow from Public API to Cache")).toBeAttached();
});

test("a pending move survives a restart with the same identity and camera", async ({
  page: ada,
  host,
}) => {
  const bob = await pair(ada, host);
  await tool(ada, "Zoom in").click();
  const self = roster(ada).locator("li").first();
  const previous = await self.getAttribute("title");
  const attempts: Batch[] = [];
  await ada.route("**/api/batches?*", async (route) => {
    attempts.push(route.request().postDataJSON());
    if (attempts.length === 1) await route.abort();
    else await route.continue();
  });
  await host.stop();
  await expect(ada.getByText(/Reconnecting/)).toBeVisible();
  await expect(roster(ada)).not.toContainText("bob");
  await expect(tool(ada, "Rectangle")).toBeDisabled();
  await expect(tool(ada, "Reset view, 125%")).toBeVisible();
  await host.restart();
  await expect(self).not.toHaveAttribute("title", String(previous));
  await expect(bob.locator("[data-id] text")).toHaveText("ada");
  await canvas(ada).focus();
  await ada.keyboard.press("ArrowRight");
  await expect(ada.getByText(/Retrying/)).toBeVisible();
  await expect(tool(ada, "Rectangle")).toBeDisabled();
  await host.restart();
  await expect(ada.getByText("Rev 2")).toBeVisible({ timeout: 10000 });
  await expect(bob.getByText("Rev 2")).toBeVisible();
  await expect(bob.locator("[data-id] text")).toHaveText("ada");
  await expect(tool(ada, "Reset view, 125%")).toBeVisible();
  await expect(tool(ada, "Rectangle")).toBeEnabled();
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
});

test("a lost acknowledgment replays the original batch after reload without rewinding", async ({
  page,
  host,
  request,
}) => {
  await page.goto(url(host));
  let pending: Batch | undefined;
  await page.route("**/api/batches?*", async (route) => {
    pending = route.request().postDataJSON();
    await route.abort();
  });
  await tool(page, "Add rectangle").click();
  await label(page).fill("API");
  await label(page).press("Enter");
  await expect(page.getByText(/Retrying/)).toBeVisible();
  await page.goto("about:blank");
  await page.unroute("**/api/batches?*");
  // The host commits after this tab loses both delivery channels.
  const endpoint = `${host.origin}/api/batches?id=ada&kind=human`;
  const accepted = await request.post(endpoint, { data: pending });
  expect(accepted.ok()).toBeTruthy();
  const object = pending?.operations[0];
  if (object?.op !== "create") throw new Error("Missing pending creation");
  const later = await request.post(`${host.origin}/api/batches?id=ada&kind=agent`, {
    data: {
      baseRevision: 1,
      requestId: pending?.requestId,
      operations: [
        { op: "patch", id: object.object.id, patch: { field: "label", value: "Later" } },
      ],
    },
  });
  expect(later.ok()).toBeTruthy();
  await host.restart();
  const replay = page.waitForResponse(
    (r) => r.url() === endpoint && r.request().method() === "POST",
  );
  await page.goto(url(host));
  const receipt = await replay;
  expect(receipt.request().postDataJSON()).toEqual(pending);
  expect(await receipt.json()).toMatchObject({ replayed: true, change: { revision: 1 } });
  await expect(tool(page, "Rectangle")).toBeEnabled();
  await expect(page.getByText("Rev 2")).toBeVisible();
  await expect(page.getByText("Agent · ada")).toBeVisible();
  await expect(page.locator("[data-id]")).toHaveText("Later");
});

test("an HTTP acknowledgment keeps editing paused until its live snapshot arrives", async ({
  page,
  host,
}) => {
  let deliver: (() => void) | undefined;
  await page.routeWebSocket(/\/api\/live\?/, (client) => {
    const server = client.connectToServer();
    server.onMessage((message) => {
      if (JSON.parse(String(message)).type === "board") deliver = () => client.send(message);
      else client.send(message);
    });
  });
  await page.goto(url(host));
  await tool(page, "Add rectangle").click();
  await label(page).fill("API");
  const response = page.waitForResponse(
    (r) => r.url().includes("/api/batches") && r.request().method() === "POST",
  );
  await label(page).press("Enter");
  expect(await (await response).json()).toMatchObject({ change: { revision: 1 } });
  await expect.poll(() => !!deliver).toBe(true);
  await expect(page.getByText(/Saving/)).toBeVisible();
  await expect(page.getByText("Rev 0")).toBeVisible();
  await expect(tool(page, "Rectangle")).toBeDisabled();
  deliver?.();
  await expect(tool(page, "Rectangle")).toBeEnabled();
  await expect(page.locator("[data-id]")).toHaveText("API");
  await expect(page.getByText("Rev 1")).toBeVisible();
});

test("clicking another box while saving a label updates the agent's selection", async ({
  page: ada,
  host,
}) => {
  const bob = await pair(ada, host);
  await add(ada, "Database", 560);
  await canvas(ada).getByText("Database").dblclick();
  await label(ada).fill("Storage");
  await canvas(ada).getByText("API").click();
  await expect(bob.getByText("Rev 3")).toBeVisible();
  await expect(bob.locator('[aria-label="API"] text')).toHaveText("ada");
  const result = await agent(host).done;
  expect(result.code, result.output).toBe(0);
  await expect(bob.getByText("Storage")).toBeVisible();
  await expect(bob.getByLabel("Arrow from Public API to Cache")).toBeAttached();
});

test("a fresh agent batch leaves the existing cache visible", async ({ page, host }) => {
  const bob = await pair(page, host);
  for (const name of ["Public API", "Gateway"]) {
    const result = await agent(host, "--label", name).done;
    expect(result.code, result.output).toBe(0);
  }
  const caches = canvas(bob).getByText("Cache", { exact: true });
  await expect(caches).toHaveCount(2);
  await expect(bob.getByLabel("Arrow from Gateway to Cache")).toHaveCount(2);
  const [first, second] = await caches.evaluateAll((nodes) =>
    nodes.map((node) => node.getBoundingClientRect()),
  );
  expect(second.top).toBeGreaterThan(first.bottom);
});
