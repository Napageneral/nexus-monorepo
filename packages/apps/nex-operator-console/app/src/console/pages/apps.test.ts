import { render } from "lit";
import { describe, expect, it, vi } from "vitest";
import { renderAppsPage, type AppsPageProps } from "./apps.ts";

function createProps(overrides: Partial<AppsPageProps> = {}): AppsPageProps {
  return {
    loading: false,
    loaded: true,
    error: null,
    adapters: [],
    onRefresh: vi.fn(),
    onSelectAdapter: vi.fn(),
    onOAuthStart: vi.fn(),
    ...overrides,
  };
}

describe("apps page", () => {
  it("renders platform picker when no adapters", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    render(renderAppsPage(createProps({ adapters: [] })), container);

    const heading = container.querySelector(".console-platform-picker-title");
    expect(heading).not.toBeNull();
    expect(heading?.textContent).toContain("Hey Tyler Brandt");

    const grid = container.querySelector(".console-platform-grid");
    expect(grid).not.toBeNull();
    expect(grid?.querySelectorAll(".console-platform-icon").length).toBeGreaterThan(0);

    document.body.removeChild(container);
  });

  it("renders a loading state before connector inventory resolves", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    render(renderAppsPage(createProps({ loaded: false, adapters: [] })), container);

    expect(container.textContent).toContain("Loading connectors");
    expect(container.querySelector(".console-platform-picker")).toBeNull();

    document.body.removeChild(container);
  });

  it("renders an error state when connector inventory fails", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    render(
      renderAppsPage(createProps({ loaded: true, error: "runtime timeout", adapters: [] })),
      container,
    );

    expect(container.textContent).toContain("Could not load connectors");
    expect(container.textContent).toContain("runtime timeout");
    expect(container.querySelector(".console-platform-picker")).toBeNull();

    document.body.removeChild(container);
  });

  it("renders connected apps table when adapters exist", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    render(
      renderAppsPage(
        createProps({
          adapters: [
            {
              connectionId: "gmail-test",
              adapter: "gmail",
              name: "Gmail",
              status: "connected",
              authMethod: "oauth2",
              account: null,
              lastSync: null,
              error: null,
            },
          ],
        }),
      ),
      container,
    );

    const table = container.querySelector(".console-table");
    expect(table).not.toBeNull();

    const badge = container.querySelector(".console-badge--success");
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toContain("Active");

    expect(container.textContent).toContain("Gmail");

    document.body.removeChild(container);
  });

  it("renders get started cards", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    render(
      renderAppsPage(
        createProps({
          adapters: [
            {
              connectionId: "slack-test",
              adapter: "slack",
              name: "Slack",
              status: "connected",
              authMethod: "oauth2",
              account: null,
              lastSync: null,
              error: null,
            },
          ],
        }),
      ),
      container,
    );

    const section = container.querySelector(".console-get-started-section");
    expect(section).not.toBeNull();

    const label = container.querySelector(".console-get-started-label");
    expect(label?.textContent).toContain("Get started");

    const cards = container.querySelectorAll(".console-get-started-card");
    expect(cards.length).toBe(3);

    document.body.removeChild(container);
  });
});
