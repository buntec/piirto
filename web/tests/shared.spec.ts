import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test as base, expect, type Page, type Route } from "@playwright/test";
import type { Batch } from "../editor";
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

test("the paused agent extends Ada's selection across Bob's move, once", async ({
  page: ada,
  host,
  request,
}) => {
  const bob = await pair(ada, host);
  await add(ada, "Database", 560);
  await tool(ada, "Arrow").click();
  await canvas(ada).getByText("API").click();
  await canvas(ada).getByText("Database").click();
  await expect(bob.getByLabel("Arrow from API to Database")).toBeAttached();
  await canvas(ada).getByText("API").click();
  await expect(bob.locator('[aria-label="API"] text')).toHaveText("ada");
  await expect(canvas(bob).locator("text")).toHaveCount(2); // cursor and selection
  await tool(ada, "Zoom in").click();
  await expect(tool(bob, "Reset view, 100%")).toBeVisible();

  const planner = agent(host, "--pause");
  const batch = await planner.pause();
  expect(batch.baseRevision).toBe(3);
  await canvas(bob).getByText("API").click();
  await bob.keyboard.press("ArrowRight");
  await expect(ada.getByText("Rev 4")).toBeVisible();
  const result = await planner.submit();
  expect(result.code, result.output).toBe(0);
  for (const page of [ada, bob]) {
    await expect(page.getByText("Agent · planner")).toBeVisible();
    await expect(page.getByText("Rev 5")).toBeVisible();
    await expect(page.locator('[data-id][aria-label="Public API"]')).toHaveAttribute(
      "transform",
      /^translate\(148 /,
    );
    await expect(page.getByLabel("Arrow from Public API to Database")).toBeAttached();
    await expect(page.getByLabel("Arrow from Public API to Cache")).toBeAttached();
  }
  const replay = await request.post(`${host.origin}/api/batches?id=planner&kind=agent`, {
    data: batch,
  });
  expect(await replay.json()).toMatchObject({
    replayed: true,
    change: { revision: 5, requestId: batch.requestId },
  });
  await expect(ada.locator("[data-id]")).toHaveCount(5);
  await expect(tool(ada, "Reset view, 125%")).toBeVisible();
  await ada.setViewportSize({ width: 360, height: 640 });
  await expect(roster(ada).getByText("bob")).toBeInViewport({ ratio: 1 });
  await expect(ada.getByText("Agent · planner")).toBeInViewport({ ratio: 1 });
  await bob.close();
  await expect(roster(ada)).not.toContainText("bob");
  await expect(canvas(ada).locator("text")).toHaveCount(0);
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
