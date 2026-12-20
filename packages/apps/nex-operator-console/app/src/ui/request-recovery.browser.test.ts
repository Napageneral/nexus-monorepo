import { render } from "lit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderAgentsPage } from "../console/pages/agents.js";
import {
  handleChannelConfigSave,
  handleNostrProfileCancel,
  handleNostrProfileEdit,
  handleNostrProfileFieldChange,
  handleNostrProfileImport,
  handleNostrProfileSave,
} from "./app-channels.js";
import type { NexusApp } from "./app.js";
import { renderCopyAsMarkdownButton } from "./chat/copy-as-markdown.js";
import "./components/resizable-divider.js";
import { createAgent, type AgentsState } from "./controllers/agents.js";
import { loadLogs, type LogsState } from "./controllers/logs.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function profile() {
  const host = {
    channelsSnapshot: { channelAccounts: { nostr: [{ accountId: "other" }] } },
  } as unknown as NexusApp;
  handleNostrProfileEdit(host, "team/a", { name: "draft" });
  return host;
}

describe("profile requests", () => {
  it("writes the selected account and preserves later edits", async () => {
    const host = profile();
    const send = vi.fn().mockResolvedValue(Response.json({ persisted: true }));
    vi.stubGlobal("fetch", send);
    const pending = handleNostrProfileSave(host);
    handleNostrProfileFieldChange(host, "name", "newer");
    await pending;
    expect(send).toHaveBeenCalledWith("/api/channels/nostr/team%2Fa/profile",
      expect.objectContaining({ method: "PUT" }));
    expect(host.nostrProfileFormState).toMatchObject({
      values: { name: "newer" }, original: { name: "draft" }, saving: false,
    });
  });

  it("does not race import against publish", async () => {
    const host = profile();
    const send = vi.fn().mockImplementation(() => Promise.resolve(Response.json({ persisted: true })));
    vi.stubGlobal("fetch", send);
    await Promise.all([handleNostrProfileSave(host), handleNostrProfileImport(host)]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(host.nostrProfileFormState?.saving).toBe(false);
  });

  it("retires a pending import when the form is replaced", async () => {
    const host = profile();
    const send = vi.fn().mockResolvedValue(Response.json({ imported: { name: "old" } }));
    vi.stubGlobal("fetch", send);
    const pending = handleNostrProfileImport(host);
    handleNostrProfileEdit(host, "next", { name: "next" });
    await pending;
    expect(host.nostrProfileFormState?.values.name).toBe("next");
    expect(send.mock.calls[0][1].signal.aborted).toBe(true);
  });

  it("does not reopen a cancelled form on network failure", async () => {
    const host = profile();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const pending = handleNostrProfileSave(host);
    handleNostrProfileCancel(host);
    await pending;
    expect(host.nostrProfileFormState).toBeNull();
  });

  it("recovers on HTTP failure, invalid JSON and rejection", async () => {
    const host = profile();
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(new Response("invalid"))
      .mockRejectedValueOnce(new Error("offline")));
    for (const message of ["503", "200", "offline"]) {
      await handleNostrProfileImport(host);
      expect(host.nostrProfileFormState?.importing).toBe(false);
      expect(host.nostrProfileFormState?.error).toContain(message);
    }
  });
});

it("keeps a failed channel config save visible without fetching over the draft", async () => {
  const request = vi.fn().mockRejectedValueOnce(new Error("denied")).mockResolvedValue({});
  const host = { connected: true, client: { request }, configSnapshot: { hash: "v1" } } as unknown as NexusApp;
  await handleChannelConfigSave(host);
  expect(host.lastError).toContain("denied");
  expect(request).toHaveBeenCalledTimes(1);
});

it("does not append stale poll results after a log reset", async () => {
  let finish!: (value: unknown) => void;
  const request = vi.fn().mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ lines: ["new"], cursor: 2 });
  const state = { client: { request }, connected: true, logsCursor: 8, logsEntries: [] } as unknown as LogsState;
  const old = loadLogs(state, { quiet: true });
  await loadLogs(state, { reset: true });
  finish({ lines: ["old"], cursor: 9 });
  await old;
  expect(state.logsCursor).toBe(2);
  expect(state.logsEntries.map(entry => entry.raw)).toEqual(["new"]);
  expect(state.logsLoading).toBe(false);
});

it("presents retry instead of a false empty Agents list", () => {
  const onRefresh = vi.fn();
  const root = document.createElement("div");
  render(renderAgentsPage({ error: "offline", loading: false, agentsList: null,
    onSelectAgent: vi.fn(), onCreateAgent: vi.fn(), onRefresh }), root);
  expect(root.textContent).toContain("offline");
  expect(root.textContent).not.toContain("No agents yet");
  root.querySelector("button")?.click();
  expect(onRefresh).toHaveBeenCalledOnce();
});

it("issues one create and one refresh for a double click", async () => {
  const request = vi.fn().mockResolvedValueOnce({ id: "one" }).mockResolvedValue({ agents: [] });
  const state = { client: { request }, connected: true } as unknown as AgentsState;
  await Promise.all([createAgent(state, { name: "one" }), createAgent(state, { name: "one" })]);
  expect(request.mock.calls.map(([method]) => method)).toEqual(["agents.create", "agents.list"]);
  expect(state.agentsLoading).toBe(false);
});

it("releases the copy button even when detached during the write", async () => {
  const root = document.createElement("div");
  render(renderCopyAsMarkdownButton("example"), root);
  const button = root.querySelector("button")!;
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  document.body.append(root);
  button.click();
  root.remove();
  await vi.waitFor(() => expect(button.disabled).toBe(false));
  expect(write).toHaveBeenCalledOnce();
  expect(button.hasAttribute("aria-busy")).toBe(false);
});

it("ends dragging on disconnect", () => {
  const divider = document.createElement("resizable-divider");
  document.body.append(divider);
  divider.dispatchEvent(new MouseEvent("mousedown"));
  divider.remove();
  expect(divider.classList.contains("dragging")).toBe(false);
});

it("keeps a newer profile import busy when a cancelled request settles", async () => {
  const host = profile();
  let finish!: (response: Response) => void;
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ persisted: true }))
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve; })));
  const old = handleNostrProfileSave(host);
  handleNostrProfileEdit(host, "next", null);
  const current = handleNostrProfileImport(host);
  await old;
  expect(host.nostrProfileFormState?.importing).toBe(true);
  finish(Response.json({ imported: { name: "new" } }));
  await current;
  expect(host.nostrProfileFormState).toMatchObject({ importing: false, values: { name: "new" } });
});

it("keeps an in-flight import from overwriting an edit", async () => {
  const host = profile();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ imported: { name: "old" } })));
  const pending = handleNostrProfileImport(host);
  handleNostrProfileFieldChange(host, "name", "changed");
  await pending;
  expect(host.nostrProfileFormState).toMatchObject({ importing: false, values: { name: "changed" } });
  expect(host.nostrProfileFormState?.error).toContain("changed");
});
