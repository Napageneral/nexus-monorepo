import { render } from "lit";
import { expect, it, vi } from "vitest";
import { renderConsoleApp } from "./render-app.js";

function renderCards(state: Record<string, unknown>) {
  const root = document.createElement("div");
  render(renderConsoleApp(state as Parameters<typeof renderConsoleApp>[0]), root);
  return Array.from(root.querySelectorAll<HTMLElement>(".console-card--interactive"));
}

it("shows connection names or adapter IDs while selecting apps by adapter ID", () => {
  const selectedApps = new Set<string>();
  const cards = renderCards({
    consoleTab: "agents",
    _consoleWizardActive: true,
    _consoleWizardStep: 2,
    _consoleWizardForm: { selectedApps },
    integrationsAdapters: [
      { adapter: "calendar-api", name: "Example Calendar", status: "connected" },
      { adapter: "mail-api", name: "", status: "connected" },
    ],
    setTab: vi.fn(),
  });
  expect(cards.map((card) => card.textContent?.trim())).toEqual(["Example Calendar", "mail-api"]);
  cards[0].click();
  expect([...selectedApps]).toEqual(["calendar-api"]);
});

function searchCards(request = vi.fn()) {
  return renderCards({
    consoleTab: "memory",
    memorySubTab: "search",
    connected: true,
    client: { request },
    memorySearchResult: {
      entities: [{ id: "E1", name: "Design team" }],
      facts: [{ id: "F1", text: "Design reviews happen on Fridays." }, { id: "F2", text: "" }],
      observations: [
        { id: "O1", output_text: "The review moved to noon." },
        { id: "O2", output_text: null, episode_id: "EP1", parent_id: "O1" },
      ],
    },
  });
}

it("shows fact text and falls back to the fact ID for empty text", () => {
  const [, fact, empty] = searchCards();
  expect(fact.querySelector(".console-muted")?.textContent).toBe("Design reviews happen on Fridays.");
  expect(empty.querySelector(".console-muted")?.textContent).toBe("F2");
});

it("shows observation output and falls back to the observation ID for null", () => {
  const [, , , observation, empty] = searchCards();
  expect(observation.querySelector(".console-muted")?.textContent).toBe("The review moved to noon.");
  expect(empty.querySelector(".console-muted")?.textContent).toBe("O2");
});

it("omits scores and opens the observation itself without an entity link", async () => {
  const { href } = window.location;
  const previous = window.history.state;
  const request = vi.fn().mockResolvedValue(null);
  const cards = searchCards(request);
  expect(cards).toHaveLength(5);
  for (const card of cards) expect(card.textContent).not.toContain("score:");
  expect(cards[0].textContent).toContain("entity: E1");
  expect(cards[4].textContent).not.toContain("entity:");
  try {
    cards[4].click();
    await vi.waitFor(() => expect(new URL(location.href).searchParams.get("memory_detail_id")).toBe("O2"));
    expect(request).toHaveBeenCalledExactlyOnceWith("memory.review.observation.get", {
      observation_id: "O2",
    });
  } finally {
    window.history.replaceState(previous, "", href);
  }
});
