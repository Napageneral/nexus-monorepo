import { render } from "lit";
import { expect, it } from "vitest";
import { renderConsoleApp } from "./render-app.js";

it("renders the Records database and empty Monitor activity icons", () => {
  const root = document.createElement("div");
  const { href } = window.location;
  const previousState = window.history.state;
  try {
    window.history.replaceState({}, "", "/operator/monitor");
    const state = { basePath: "/operator", tab: "system" } as Parameters<typeof renderConsoleApp>[0];
    render(renderConsoleApp(state), root);
    const records = Array.from(root.querySelectorAll(".console-nav-tab")).find(
      (tab) => tab.textContent?.trim() === "Records",
    );
    const empty = root.querySelector(".console-card > p.console-muted")?.parentElement;
    expect(empty?.textContent).toContain("No operations yet");
    expect.soft(records?.querySelector('svg[viewBox="0 0 24 24"] ellipse')).toBeTruthy();
    expect.soft(empty?.querySelector('svg[viewBox="0 0 24 24"] path')?.getAttribute("d")).toBeTruthy();
  } finally {
    window.history.replaceState(previousState, "", href);
  }
});
