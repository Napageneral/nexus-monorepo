import { render } from "lit";
import { expect, it, vi } from "vitest";
import { refreshActiveTab } from "../ui/app-settings.ts";
import { renderConsoleApp } from "./render-app.js";

it("shows only the pages the runtime can answer, each with its icon", () => {
  const root = document.createElement("div");
  const { href } = window.location;
  const previousState = window.history.state;
  try {
    window.history.replaceState({}, "", "/operator/records");
    const state = { basePath: "/operator", tab: "integrations" } as Parameters<typeof renderConsoleApp>[0];
    render(renderConsoleApp(state), root);
    const tabs = Array.from(root.querySelectorAll(".console-nav-tab"));
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual(["Connectors", "Jobs", "Records", "Identity"]);
    for (const tab of tabs) expect.soft(tab.querySelector('svg[viewBox="0 0 24 24"]')).toBeTruthy();
    expect.soft(tabs[2].querySelector("ellipse")).toBeTruthy();
  } finally {
    window.history.replaceState(previousState, "", href);
  }
});

it("loads both Records lists on entry and only the visible list on subsequent actions", async () => {
  const root = document.createElement("div");
  const { href } = window.location;
  const previousState = window.history.state;
  const request = vi.fn(async (method: string) =>
    method === "records.list" ? { records: [{ id: "first" }, { id: "second" }] } : { channels: [] },
  );
  const state = {
    basePath: "/app/console",
    tab: "integrations",
    connected: true,
    client: { request },
    recordsLimit: 1,
    recordsOffset: 0,
    recordsPlatformFilter: "",
    requestUpdate: () => render(renderConsoleApp(state), root),
  } as unknown as Parameters<typeof renderConsoleApp>[0] & Parameters<typeof refreshActiveTab>[0];

  async function expectReads(...methods: string[]) {
    await Promise.all(request.mock.results.map((result) => result.value));
    expect(request.mock.calls.map(([method]) => method)).toEqual(methods);
    request.mockClear();
    state.requestUpdate();
  }

  function click(label: string) {
    const button = Array.from(root.querySelectorAll("button")).find((btn) => btn.textContent?.trim() === label);
    expect(button, label).toBeDefined();
    button!.click();
  }

  try {
    window.history.replaceState({}, "", "/app/console/records");
    await refreshActiveTab(state);
    await expectReads("records.list", "channels.list");

    click("Next");
    await expectReads("records.list");
    expect(state.recordsOffset).toBe(1);

    click("Channels");
    await expectReads("channels.list");
    expect(state.recordsOffset).toBe(1);
    click("Refresh");
    await expectReads("channels.list");
    expect(state.recordsOffset).toBe(1);

    click("Search");
    await expectReads();
    click("Browse");
    await expectReads("records.list");
    expect(state.recordsOffset).toBe(0);

    click("Next");
    await expectReads("records.list");
    const filter = root.querySelector("select")!;
    filter.value = "slack";
    filter.dispatchEvent(new Event("change"));
    expect(request).toHaveBeenCalledWith("records.list", expect.objectContaining({ platform: "slack", offset: 0 }));
    await expectReads("records.list");

    click("Refresh");
    await expectReads("records.list");
  } finally {
    window.history.replaceState(previousState, "", href);
  }
});
