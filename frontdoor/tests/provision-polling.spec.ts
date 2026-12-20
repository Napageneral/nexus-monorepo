import { readFileSync } from "node:fs";
import { expect, test, type Page } from "playwright/test";

const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");

async function setup(page: Page) {
  const paths: string[] = [];
  const session = {
    authenticated: true, session_id: "session", active_server_id: "B",
    latest_provisioning: { requestId: "unrelated", status: "ready" },
  };
  const record = { status: "provisioning", request_id: "other" };
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"));
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path === "/") return route.fulfill({ contentType: "text/html", body: html });
    paths.push(path + url.search);
    if (path === "/api/auth/session") return route.fulfill({ json: session });
    if (path === "/api/servers") return route.fulfill({ json: { items: [{ server_id: "B" }] } });
    if (path.endsWith("/status")) return route.fulfill({ json: { request: record } });
    return route.fulfill({ json: { items: [], server: { server_id: path.split("/").pop(), status: record.status } } });
  });
  await page.goto("https://dashboard.invalid/");
  await expect(page.locator("[data-server-id=B]")).toHaveCount(1);
  await page.evaluate("startProvisionPolling('beta', {serverId:'B'})");
  return { paths, record, session };
}

test("a stalled body never overlaps a tick and replacement owns the only ready modal", async ({ page }) => {
  const { paths, record } = await setup(page);
  await page.evaluate(`
    const original = window.fetch;
    window.fetch = (url, options) => {
      if (url !== '/api/servers/A') return original(url, options);
      window.hits = (window.hits || 0) + 1;
      return Promise.resolve(new Response(new ReadableStream({
        start(controller) {
          window.finish = () => {
            controller.enqueue(new TextEncoder().encode(JSON.stringify({server:{server_id:'A', status:'running'}})));
            controller.close();
          };
        }
      })));
    };
    startProvisionPolling('alpha', {serverId:'A'});
  `);
  await page.clock.runFor(1000);
  await expect.poll(() => page.evaluate("window.hits")).toBe(1);
  await page.clock.runFor(10000);
  expect(await page.evaluate("window.hits")).toBe(1);
  await page.evaluate("startProvisionPolling('beta', {serverId:'B'}); window.finish()");
  await page.clock.runFor(1000);
  await expect.poll(() => paths).toContain("/api/servers/B");
  await expect(page.locator("#appReadyOverlay")).toBeHidden();
  await expect(page.locator("#provisionBanner")).toBeVisible();
  record.status = "running";
  await page.clock.runFor(3000);
  await expect(page.locator("#appReadyTitle")).toHaveText("Beta is ready!");
  const count = paths.length;
  await page.clock.runFor(60000);
  expect(paths).toHaveLength(count);
});

for (const reason of ["failed", "logout", "auth loss", "expiry"]) {
  test("stops polling on " + reason, async ({ page }) => {
    const { paths, record, session } = await setup(page);
    if (reason === "failed") record.status = "failed";
    if (reason === "auth loss") session.authenticated = false;
    if (reason === "logout") await page.evaluate("signOut()");
    if (reason === "expiry") await page.clock.fastForward(300001);
    else await page.clock.runFor(1000);
    await expect.poll(() => page.evaluate("provisioning === null")).toBe(true);
    if (reason === "failed") await expect(page.locator("#provisionTitle")).toContainText("failed");
    if (reason === "expiry") await expect(page.locator("#retryProvision")).toBeVisible();
    await expect(page.locator("#appReadyOverlay")).toBeHidden();
    const count = paths.length;
    await page.clock.runFor(60000);
    expect(paths).toHaveLength(count);
  });
}

test("automatic provisioning requires the exact request even when another is ready", async ({ page }) => {
  const { paths, record } = await setup(page);
  record.status = "ready";
  await page.evaluate("startProvisionPolling('beta', {requestId:'wanted'})");
  await page.clock.runFor(1000);
  await expect.poll(() => paths).toContain("/api/servers/provisioning/status?request_id=wanted");
  await expect(page.locator("#appReadyOverlay")).toBeHidden();
  record.request_id = "wanted";
  await page.clock.runFor(3000);
  await expect(page.locator("#appReadyTitle")).toHaveText("Beta is ready!");
});

test("replacement during the final refresh cannot present the previous product", async ({ page }) => {
  const { record } = await setup(page);
  record.status = "running";
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  let refreshing = false;
  await page.route("**/api/servers", async route => {
    refreshing = true;
    await wait;
    await route.fulfill({ json: { items: [{ server_id: "B" }] } });
  });
  await page.clock.runFor(1000);
  await expect.poll(() => refreshing).toBe(true);
  await page.evaluate("startProvisionPolling('gamma', {serverId:'C'})");
  const response = page.waitForResponse("**/api/servers");
  release();
  await (await response).finished();
  await expect(page.locator("#appReadyOverlay")).toBeHidden();
  await page.clock.runFor(1000);
  await expect(page.locator("#appReadyTitle")).toHaveText("Gamma is ready!");
});

test("cloud entry binds its returned server and product without an automatic request", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"));
  const paths: string[] = [];
  await page.route("**/*", route => {
    const path = new URL(route.request().url()).pathname;
    paths.push(path);
    if (path === "/") return route.fulfill({ contentType: "text/html", body: html });
    if (path === "/api/auth/session") return route.fulfill({ json: {
      authenticated: true, session_id: "fixture", active_server_id: "unrelated",
    } });
    if (path === "/api/entry/resolve") return route.fulfill({ json: { action: "create_server_and_install" } });
    if (path === "/api/entry/execute") return route.fulfill({ json: { app_id: "beta", server_id: "C" } });
    if (path === "/api/servers/C") return route.fulfill({ json: { server: { server_id: "C", status: "running" } } });
    return route.fulfill({ json: { server_id: "C", items: [] } });
  });
  await page.goto("https://dashboard.invalid/?product=beta&provisioning=1");
  await expect(page.locator("#serverDetailId")).toHaveText("C");
  await page.clock.runFor(1000);
  await expect(page.locator("#appReadyTitle")).toHaveText("Beta is ready!");
  expect(paths.filter(path => path === "/api/entry/execute")).toHaveLength(1);
  expect(paths).not.toContain("/api/servers/unrelated");
  expect(new URL(page.url()).searchParams.has("provisioning")).toBe(false);
});
