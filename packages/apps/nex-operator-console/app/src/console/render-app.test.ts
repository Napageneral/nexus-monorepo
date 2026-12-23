import { render } from "lit";
import { expect, it } from "vitest";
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
