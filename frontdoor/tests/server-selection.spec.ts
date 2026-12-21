import { readFileSync } from "node:fs";
import { expect, test, type Page } from "playwright/test";

const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");

async function dashboard(page: Page, hold = "") {
  const requests: string[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/*", async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === "/") return route.fulfill({ contentType: "text/html", body: html });
    const selected = req.postDataJSON()?.server_id;
    const key = selected ? path + "/" + selected : path;
    requests.push(key);
    if (key === hold) await held;
    if (path === "/api/auth/session") return route.fulfill({ json: { authenticated: true, active_server_id: "A" } });
    if (path === "/api/servers") return route.fulfill({ json: { items: [{ server_id: "A" }, { server_id: "B" }] } });
    if (selected) return route.fulfill({ json: { server_id: selected } });
    const id = path.split("/")[3];
    return route.fulfill({ json: {
      server: { server_id: id, status: "running", display_name: "name-" + id },
      server_id: id, items: id ? [{ app_id: "app-" + id }] : [],
    } });
  });
  await page.goto("https://dashboard.invalid/");
  await expect(page.locator("[data-server-id=A]")).toBeVisible();
  return { requests, release };
}

test("serializes selection writes and ignores obsolete details", async ({ page }) => {
  const { release, requests } = await dashboard(page, "/api/servers/select/A");
  await page.click("[data-server-id=A]");
  await expect.poll(() => requests).toContain("/api/servers/select/A");
  await page.click("#backToServers");
  await page.click("[data-server-id=B]");
  expect(requests).not.toContain("/api/servers/select/B");
  release();
  await expect(page.locator("#serverDetailId")).toHaveText("B");
  expect(requests).not.toContain("/api/servers/A");
});

test("late A apps cannot replace B and mismatched archive or destroy cannot dispatch", async ({ page }) => {
  const { release, requests } = await dashboard(page, "/api/servers/A/apps");
  await page.click("[data-server-id=A]");
  await expect.poll(() => requests).toContain("/api/servers/A/apps");
  await page.click("#backToServers");
  await page.click("[data-server-id=B]");
  await expect(page.locator("#serverDetailId")).toHaveText("B");
  release();
  await page.click("#deleteServerBtn");
  await expect(page.locator("#deleteServerModalName")).toContainText("name-B");
  await page.evaluate("state.selectedServerId = 'A'");
  await page.click("#confirmDeleteServerBtn");
  await page.click("#cancelDeleteServerBtn");
  await page.evaluate("state.selectedServerId = 'B'; window.confirm = () => { state.selectedServerId = 'A'; return true }");
  await page.click("#destroyServerBtn");
  expect(requests.filter(path => /archive|destroy/.test(path))).toEqual([]);
  await expect(page.locator("#serverAppGrid")).toContainText("app-B");
  await expect(page.locator("#serverDetailName")).toHaveValue("name-B");
});

for (const failure of ["selection", "wrong apps", "body"]) {
  test("clears A synchronously and keeps B disabled on " + failure, async ({ page }) => {
    await page.clock.install();
    await dashboard(page);
    await page.click("[data-server-id=A]");
    await page.click("#deleteServerBtn");
    if (failure === "selection") {
      await page.route("**/select", route => route.fulfill({ status: 403, json: {} }));
    } else if (failure === "wrong apps") {
      await page.route("**/B/apps", route => route.fulfill({ json: { server_id: "A", items: [] } }));
    } else {
      await page.evaluate(() => {
        const original = window.fetch;
        window.fetch = (url, options) => {
          if (url !== "/api/servers/B") return original(url, options);
          return Promise.resolve(new Response(new ReadableStream({
            start(controller) {
              options!.signal!.addEventListener("abort", () => controller.error(Error("aborted")));
            },
          })));
        };
      });
    }
    await page.evaluate("void openServerDetail('B')");
    await expect(page.locator("#serverDetailId")).toHaveText("");
    await expect(page.locator("#deleteServerModal")).toBeHidden();
    await expect(page.locator("#serverAppGrid")).toBeEmpty();
    await expect(page.locator("#destroyServerBtn")).toBeDisabled();
    if (failure === "body") {
      await page.waitForFunction("state.selectedServerId === 'B'");
      await page.clock.runFor(15001);
    }
    await expect(page.locator("#serverDetailTier")).toContainText("Could not");
    await expect(page.locator("#confirmDeleteServerBtn")).toBeDisabled();
  });
}

test("a completed archive cannot reopen a dismissed panel", async ({ page }) => {
  const { requests, release } = await dashboard(page, "/api/servers/A/archive");
  await page.click("[data-server-id=A]");
  await page.click("#deleteServerBtn");
  await page.click("#confirmDeleteServerBtn");
  await expect.poll(() => requests).toContain("/api/servers/A/archive");
  await page.click("#backToServers");
  const response = page.waitForResponse("**/archive");
  release();
  await (await response).finished();
  await expect(page.locator("#viewServerDetail")).toBeHidden();
  expect(requests.filter(path => path.endsWith("/select/A"))).toHaveLength(1);
});
