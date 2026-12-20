import { expect, it } from "vitest";
import { icons } from "../ui/icons.js";
import { CONSOLE_TABS, consoleIconForTab } from "./navigation.js";

it("resolves every Console tab to a registered icon", () => {
  for (const tab of CONSOLE_TABS) {
    expect(icons[consoleIconForTab(tab)], tab).toBeDefined();
  }
  expect(consoleIconForTab("records")).toBe(Object.hasOwn(icons, "database") ? "database" : "folder");
});
