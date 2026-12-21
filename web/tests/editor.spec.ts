import { expect, type Page, test } from "@playwright/test";
import agent from "../../fixtures/agent.json" with { type: "json" };
import move from "../../fixtures/move.json" with { type: "json" };
import type { Batch } from "../editor";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const board = (page: Page) => page.getByRole("application", { name: "Board" });
const input = (page: Page) => page.getByLabel("Rectangle label");
const edits = (page: Page) => page.evaluate(() => window.host.edits);

test("start from blank, label two boxes, connect and delete", async ({ page }) => {
  await page.goto("/");
  await button(page, "Add rectangle").click();
  await input(page).fill("API");
  await input(page).press("Enter");
  await expect(page.getByText(/Rev 1/)).toBeVisible();
  await button(page, "Rectangle").click();
  await board(page).click({ position: { x: 220, y: 300 } });
  await input(page).fill("Database");
  await input(page).press("Enter");
  await button(page, "Arrow").click();
  await page.getByText("API", { exact: true }).click();
  await page.getByText("Database", { exact: true }).click();
  await expect(page.getByLabel("Arrow from API to Database")).toBeAttached();
  await expect(page.getByText(/Rev 3/)).toBeVisible();
  await button(page, "Delete").click();
  await expect(page.locator("[data-id]")).toHaveCount(2);
  await page.getByText("API", { exact: true }).dblclick();
  await input(page).fill("Gateway");
  await input(page).press("Enter");
  await expect(page.getByText("Gateway")).toBeVisible();
  await expect(page.getByText(/Rev 5/)).toBeVisible();
});

test("shortcuts stay on canvas, text fields and host controls remain usable", async ({ page }) => {
  await page.goto("/");
  await button(page, "Try example").click();
  await page.locator("[data-id=api]").click();
  const title = page.getByLabel("Board title");
  await title.fill("Host");
  await title.press("End");
  await title.press("Backspace");
  await title.press("Home");
  await title.press("Delete");
  await expect(title).toHaveValue("os");
  await button(page, "My board").focus();
  await page.keyboard.press("Delete");
  await expect(page.getByText(/Rev 1 · 1 selected/)).toBeVisible();
  await button(page, "Edit label").click();
  await input(page).press("Backspace");
  await input(page).press("Escape");
  await expect(board(page)).toBeFocused();
  await expect(page.locator("[data-id=api]")).toHaveText("API");
  await page.keyboard.press("Delete");
  await expect(page.locator("[data-id]")).toHaveCount(2);
  await expect(page.getByText(/Rev 2/)).toBeVisible();
});

test("keyboard toolbar navigation, cancellation and narrow screens", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto("/");
  await button(page, "Select").focus();
  await page.keyboard.press("ArrowRight");
  await expect(button(page, "Rectangle")).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await expect(board(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await input(page).press("Escape");
  await expect(button(page, "Add rectangle")).toBeVisible();
  await expect(button(page, "Delete")).toBeInViewport({ ratio: 1 });
  await expect(page.locator("[data-id]")).toHaveCount(0);
});

test("Escape cancels tools from editor controls and leaves host focus alone", async ({ page }) => {
  await page.goto("/");
  const ink = button(page, "Ink");
  await ink.click();
  await expect(ink).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(button(page, "Select")).toHaveAttribute("aria-pressed", "true");
  await expect(board(page)).toBeFocused();

  await button(page, "Pan").click();
  const title = page.getByLabel("Board title");
  await title.press("Escape");
  await expect(title).toBeFocused();
  await expect(button(page, "Pan")).toHaveAttribute("aria-pressed", "true");
  await button(page, "Zoom in").press("Escape");
  await expect(button(page, "Select")).toHaveAttribute("aria-pressed", "true");
  await expect(board(page)).toBeFocused();
});

test("labels stay inside a narrow board at the edge and at maximum zoom", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto("/");
  await button(page, "Rectangle").click();
  await board(page).click({ position: { x: 325, y: 230 } });
  await expect(input(page)).toBeInViewport({ ratio: 1 });
  await input(page).press("Escape");
  for (let i = 0; i < 7; i++) await button(page, "Zoom in").click();
  await expect(button(page, "Reset view, 400%")).toBeVisible();
  await button(page, "Add rectangle").click();
  await expect(input(page)).toBeInViewport({ ratio: 1 });
  await input(page).fill("Gateway");
  await input(page).press("Enter");
  await expect(page.getByText("Gateway")).toBeVisible();
});

test.describe("transformed host", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/tests/host.html");
    await expect(board(page)).toBeVisible();
  });

  test("keeps the pointer anchored through wheel zoom, pan and a reversed rectangle drag", async ({
    page,
  }) => {
    await page.mouse.move(208, 136);
    await page.mouse.wheel(0, -100);
    await expect(button(page, "Reset view, 110%")).toBeVisible();
    const r = await page.locator("[data-id=api] rect").boundingBox();
    expect(r && r.x + r.width / 2).toBeCloseTo(208, 3);
    await button(page, "Reset view, 110%").click();
    await button(page, "Zoom in").click();
    await button(page, "Pan").click();
    await page.mouse.move(500, 300);
    await page.mouse.down();
    await page.mouse.move(600, 375);
    await page.mouse.up();
    // Zoom about (500,375) then pan by (125,93.75) in canvas pixels.
    // The CSS scale cancels the zoom, leaving just the host translation.
    await button(page, "Rectangle").click();
    await page.mouse.move(460, 440);
    await page.mouse.down();
    await page.mouse.move(280, 340, { steps: 5 });
    await page.mouse.up();
    await input(page).fill("Cache");
    await input(page).press("Enter");
    expect(await edits(page)).toEqual([
      {
        requestId: expect.any(String),
        baseRevision: 1,
        operations: [
          {
            op: "create",
            object: {
              type: "rectangle",
              id: expect.any(String),
              label: "Cache",
              position: { x: expect.closeTo(200, 4), y: expect.closeTo(300, 4) },
              size: { width: expect.closeTo(180, 4), height: expect.closeTo(100, 4) },
            },
          },
        ],
      },
    ]);
  });

  test("live agent changes and presence track the preview without rebasing a drag", async ({
    page,
  }) => {
    async function checkLine(id: string, expected: number[]) {
      const line = page.locator(`[data-id=${id}] path`).first();
      await expect
        .poll(async () =>
          (await line.getAttribute("d"))?.replace(/[ML]/g, "").split(" ").map(Number),
        )
        .toEqual(expected.map((n) => expect.closeTo(n, 4)));
    }
    await checkLine("api-db", [240, 120, 400, 120]);
    await page.mouse.move(208, 136);
    await page.mouse.down();
    await page.mouse.move(240, 136, { steps: 6 });
    await checkLine("api-db", [280, 120, 400, 120]);
    await page.evaluate((batch) => {
      window.host.presence = [
        { sessionId: "s1", actor: { id: "Bob", kind: "human" }, cursor: null, selection: ["db"] },
      ];
      window.host.apply(batch);
    }, agent as Batch);
    await expect(page.getByText("Public API")).toBeVisible();
    await expect(page.getByText("Bob")).toBeVisible();
    await checkLine("api-db", [280, 120, 400, 120]);
    await checkLine("api-cache", [256, 160, 424, 280]);
    expect(await edits(page)).toHaveLength(0);
    await page.mouse.up();
    expect(await edits(page)).toEqual([
      {
        requestId: expect.any(String),
        baseRevision: 1,
        operations: [
          {
            op: "patch",
            id: "api",
            patch: { field: "position", value: { x: expect.closeTo(120, 4), y: 80 } },
          },
        ],
      },
    ]);
    expect(await page.evaluate(() => window.host.selection)).toEqual(["api"]);
    await expect(page.getByText("Public API")).toBeVisible();
  });

  test("a remote deletion cancels the drag and clears presence", async ({ page }) => {
    await page.mouse.move(208, 136);
    await page.mouse.down();
    await page.mouse.move(250, 200);
    await expect.poll(() => page.evaluate(() => window.host.selection)).toEqual(["api"]);
    await page.evaluate(() =>
      window.host.apply({
        requestId: "remove",
        baseRevision: 1,
        operations: [{ op: "delete", id: "api" }],
      }),
    );
    await expect(page.locator("[data-id=api-db]")).toHaveCount(0);
    await page.mouse.up();
    expect(await edits(page)).toEqual([]);
    expect(await page.evaluate(() => window.host.selection)).toEqual([]);
  });

  test("ink and camera survive incoming snapshots, with one edit per stroke or move", async ({
    page,
  }) => {
    await button(page, "Zoom in").click();
    await button(page, "Ink").click();
    await page.evaluate((batch) => window.host.apply(batch), move as Batch);
    await expect(button(page, "Ink")).toHaveAttribute("aria-pressed", "true");
    await expect(button(page, "Reset view, 125%")).toBeVisible();
    await page.mouse.move(300, 365);
    await page.mouse.down();
    await page.mouse.move(400, 365, { steps: 10 });
    await page.mouse.up();
    const [stroke] = await edits(page);
    expect(stroke).toMatchObject({
      baseRevision: 2,
      operations: [{ op: "create", object: { type: "stroke" } }],
    });
    await button(page, "Select").click();
    await page.mouse.move(350, 365);
    await page.mouse.down();
    await page.mouse.move(350, 385);
    await page.mouse.up();
    const batches = await edits(page);
    expect(batches).toHaveLength(2);
    expect(batches[1].operations).toMatchObject([
      {
        op: "patch",
        patch: {
          field: "points",
          value: Array.from({ length: 11 }, (_, i) => ({
            x: expect.closeTo(320 + 10 * i, 4),
            y: expect.closeTo(420, 4),
          })),
        },
      },
    ]);
    await page.keyboard.press("Backspace");
    await expect(page.locator("[data-id]")).toHaveCount(4);
    expect(new Set((await edits(page)).map((b) => b.requestId)).size).toBe(3);
  });

  test("deleting from the toolbar keeps keyboard navigation on the board", async ({ page }) => {
    await page.locator("[data-id=api]").click();
    await button(page, "Delete").press("Enter");
    await expect(page.locator("[data-id=api]")).toHaveCount(0);
    await expect(board(page)).toBeFocused();
    await page.keyboard.press("]");
    await expect.poll(() => page.evaluate(() => window.host.selection)).toEqual(["db"]);
  });

  test("remote deletion cancels the focused label without submitting a stale edit", async ({
    page,
  }) => {
    await page.locator("[data-id=api]").dblclick();
    await input(page).fill("Draft");
    await page.evaluate(() =>
      window.host.apply({
        requestId: "delete",
        baseRevision: 1,
        operations: [{ op: "delete", id: "api" }],
      }),
    );
    await expect(input(page)).toHaveCount(0);
    await expect(board(page)).toBeFocused();
    expect(await edits(page)).toEqual([]);
  });

  test("opening a multiline label preserves the original until the user edits it", async ({
    page,
  }) => {
    await page.evaluate(() =>
      window.host.apply({
        requestId: "multiline",
        baseRevision: 1,
        operations: [{ op: "patch", id: "api", patch: { field: "label", value: "Public\r\nAPI" } }],
      }),
    );
    const api = page.locator("[data-id=api]");
    await api.dblclick();
    await expect(input(page)).toHaveValue("Public\nAPI");
    await input(page).press("Enter");
    expect(await edits(page)).toEqual([]);
    await page.keyboard.press("Enter");
    await input(page).press("ArrowRight");
    await input(page).press("Shift+Enter");
    await page.keyboard.insertText("v2");
    await input(page).press("Enter");
    expect(await edits(page)).toMatchObject([
      {
        baseRevision: 2,
        operations: [
          { op: "patch", id: "api", patch: { field: "label", value: "Public\nAPI\nv2" } },
        ],
      },
    ]);
  });

  test("keeps the label draft and original revision through a remote move", async ({ page }) => {
    await page.locator("[data-id=api]").dblclick();
    await input(page).fill("Gateway");
    await page.evaluate((batch) => window.host.apply(batch), move as Batch);
    await expect(page.locator("[data-id=api]")).toHaveAttribute("transform", "translate(120 140)");
    await expect(input(page)).toHaveValue("Gateway");
    await input(page).press("Enter");
    expect(await edits(page)).toMatchObject([
      {
        baseRevision: 1,
        operations: [{ op: "patch", id: "api", patch: { field: "label", value: "Gateway" } }],
      },
    ]);
  });

  test("an arrow can target a rectangle added after the first click", async ({ page }) => {
    await button(page, "Arrow").click();
    await page.locator("[data-id=api]").click();
    await page.evaluate((batch) => window.host.apply(batch), agent as Batch);
    await page.locator("[data-id=cache]").click();
    expect(await edits(page)).toMatchObject([
      {
        baseRevision: 2,
        operations: [
          { op: "create", object: { type: "arrow", endpoints: { from: "api", to: "cache" } } },
        ],
      },
    ]);
  });

  test("dragging between rectangles creates one directed arrow", async ({ page }) => {
    await button(page, "Arrow").click();
    await page.mouse.move(464, 136);
    await page.mouse.down();
    await page.mouse.move(208, 136);
    await page.mouse.up();
    expect(await edits(page)).toMatchObject([
      {
        baseRevision: 1,
        operations: [
          { op: "create", object: { type: "arrow", endpoints: { from: "db", to: "api" } } },
        ],
      },
    ]);
  });

  test("keyboard arrow creation uses the revision when both endpoints are known", async ({
    page,
  }) => {
    await button(page, "Arrow").click();
    await board(page).focus();
    await page.keyboard.press("]");
    await page.keyboard.press("Enter");
    await page.evaluate((batch) => window.host.apply(batch), move as Batch);
    await expect(page.locator("[data-id=api]")).toHaveAttribute("transform", "translate(120 140)");
    await page.keyboard.press("]");
    await page.keyboard.press("Enter");
    expect(await edits(page)).toMatchObject([
      {
        baseRevision: 2,
        operations: [
          { op: "create", object: { type: "arrow", endpoints: { from: "api", to: "db" } } },
        ],
      },
    ]);
  });

  test("holding a movement key previews one edit across a remote rename", async ({ page }) => {
    const api = page.locator("[data-id=api]");
    await api.click();
    await page.keyboard.down("ArrowRight");
    await page.keyboard.down("ArrowRight");
    await page.evaluate((batch) => window.host.apply(batch), agent as Batch);
    await expect(api).toHaveText("Public API");
    await page.keyboard.down("ArrowRight");
    await expect(api).toHaveAttribute("transform", "translate(104 80)");
    expect(await edits(page)).toEqual([]);
    await page.keyboard.up("ArrowRight");
    expect(await edits(page)).toMatchObject([
      {
        baseRevision: 1,
        operations: [
          { op: "patch", id: "api", patch: { field: "position", value: { x: 104, y: 80 } } },
        ],
      },
    ]);
  });

  test("keyboard moves cancel on Escape and finish when focus leaves", async ({ page }) => {
    await page.locator("[data-id=api]").click();
    await page.keyboard.down("ArrowRight");
    await page.keyboard.press("Escape");
    await page.keyboard.up("ArrowRight");
    expect(await edits(page)).toEqual([]);
    await page.keyboard.press("]");
    await page.keyboard.down("ArrowLeft");
    await page.keyboard.press("Tab");
    await page.keyboard.up("ArrowLeft");
    expect(await edits(page)).toMatchObject([
      {
        operations: [
          { op: "patch", id: "api", patch: { field: "position", value: { x: 72, y: 80 } } },
        ],
      },
    ]);
  });

  test("Escape discards a live preview and leaves the next move usable", async ({ page }) => {
    await page.mouse.move(208, 136);
    await page.mouse.down();
    await page.mouse.move(300, 300);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    expect(await edits(page)).toEqual([]);
    await page.locator("[data-id=api]").click();
    await page.keyboard.press("ArrowRight");
    expect(await edits(page)).toMatchObject([
      {
        baseRevision: 1,
        operations: [
          { op: "patch", id: "api", patch: { field: "position", value: { x: 88, y: 80 } } },
        ],
      },
    ]);
  });

  test("remote and local cursor coordinates use the board transform", async ({ page }) => {
    await button(page, "Zoom in").click();
    await page.mouse.move(300, 365);
    const cursor = await page.evaluate(() => window.host.cursor);
    expect(cursor).toEqual({ x: expect.closeTo(320, 4), y: expect.closeTo(400, 4) });
    await page.evaluate(() => {
      window.host.presence = [
        {
          sessionId: "s2",
          actor: { id: "Ada", kind: "human" },
          cursor: { x: 320, y: 400 },
          selection: [],
        },
      ];
      window.host.render();
    });
    const marker = await page
      .getByText("Ada")
      .locator("..")
      .evaluate((node) => {
        const origin = (node as SVGGElement).getScreenCTM();
        return { x: origin?.e, y: origin?.f };
      });
    expect(marker?.x).toBeCloseTo(300, 3);
    expect(marker?.y).toBeCloseTo(365, 3);
    await page.mouse.move(0, 0);
    await expect.poll(() => page.evaluate(() => window.host.cursor)).toBeNull();
    expect(await edits(page)).toHaveLength(0);
  });
});
