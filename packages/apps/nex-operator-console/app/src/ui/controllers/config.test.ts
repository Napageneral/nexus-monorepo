import { describe, expect, it, vi } from "vitest";
import {
  applyConfigSnapshot,
  applyConfig,
  loadConfig,
  runUpdate,
  saveConfig,
  updateConfigFormValue,
  type ConfigState,
} from "./config.ts";

function createState(): ConfigState {
  return {
    applySessionKey: "main",
    client: null,
    configActiveSection: null,
    configActiveSubsection: null,
    configApplying: false,
    configForm: null,
    configFormDirty: false,
    configFormMode: "form",
    configFormOriginal: null,
    configIssues: [],
    configLoading: false,
    configRaw: "",
    configRawOriginal: "",
    configSaving: false,
    configSchema: null,
    configSchemaLoading: false,
    configSchemaVersion: null,
    configSearchQuery: "",
    configSnapshot: null,
    configUiHints: {},
    configValid: null,
    connected: false,
    lastError: null,
    updateRunning: false,
  };
}

describe("applyConfigSnapshot", () => {
  it("does not clobber form edits while dirty", () => {
    const state = createState();
    state.configFormMode = "form";
    state.configFormDirty = true;
    state.configForm = { runtime: { mode: "local", port: 18789 } };
    state.configRaw = "{\n}\n";

    applyConfigSnapshot(state, {
      config: { runtime: { mode: "remote", port: 9999 } },
      valid: true,
      issues: [],
      raw: '{\n  "runtime": { "mode": "remote", "port": 9999 }\n}\n',
    });

    expect(state.configRaw).toBe(
      '{\n  "runtime": {\n    "mode": "local",\n    "port": 18789\n  }\n}\n',
    );
  });

  it("updates config form when clean", () => {
    const state = createState();
    applyConfigSnapshot(state, {
      config: { runtime: { mode: "local" } },
      valid: true,
      issues: [],
      raw: "{}",
    });

    expect(state.configForm).toEqual({ runtime: { mode: "local" } });
  });

  it("sets configRawOriginal when clean for change detection", () => {
    const state = createState();
    applyConfigSnapshot(state, {
      config: { runtime: { mode: "local" } },
      valid: true,
      issues: [],
      raw: '{ "runtime": { "mode": "local" } }',
    });

    expect(state.configRawOriginal).toBe('{ "runtime": { "mode": "local" } }');
    expect(state.configFormOriginal).toEqual({ runtime: { mode: "local" } });
  });

  it("preserves configRawOriginal when dirty", () => {
    const state = createState();
    state.configFormDirty = true;
    state.configRawOriginal = '{ "original": true }';
    state.configFormOriginal = { original: true };

    applyConfigSnapshot(state, {
      config: { runtime: { mode: "local" } },
      valid: true,
      issues: [],
      raw: '{ "runtime": { "mode": "local" } }',
    });

    // Original values should be preserved when dirty
    expect(state.configRawOriginal).toBe('{ "original": true }');
    expect(state.configFormOriginal).toEqual({ original: true });
  });
});

describe("updateConfigFormValue", () => {
  it("seeds from snapshot when form is null", () => {
    const state = createState();
    state.configSnapshot = {
      config: { channels: { telegram: { botToken: "t" } }, runtime: { mode: "local" } },
      valid: true,
      issues: [],
      raw: "{}",
    };

    updateConfigFormValue(state, ["runtime", "port"], 18789);

    expect(state.configFormDirty).toBe(true);
    expect(state.configForm).toEqual({
      channels: { telegram: { botToken: "t" } },
      runtime: { mode: "local", port: 18789 },
    });
  });

  it("keeps raw in sync while editing the form", () => {
    const state = createState();
    state.configSnapshot = {
      config: { runtime: { mode: "local" } },
      valid: true,
      issues: [],
      raw: "{\n}\n",
    };

    updateConfigFormValue(state, ["runtime", "port"], 18789);

    expect(state.configRaw).toBe(
      '{\n  "runtime": {\n    "mode": "local",\n    "port": 18789\n  }\n}\n',
    );
  });
});

function deferredSnapshot() {
  let resolve!: (snapshot: unknown) => void;
  const promise = new Promise<unknown>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("config write base", () => {
  const original = { hash: "A", config: { port: 1 }, raw: '{"port":1}' };
  const remote = { hash: "B", config: { port: 3 }, raw: '{"port":3}' };

  function connectedState(request: ReturnType<typeof vi.fn>) {
    const state = createState();
    state.connected = true;
    state.client = { request } as unknown as ConfigState["client"];
    state.applySessionKey = "agent:main:session";
    applyConfigSnapshot(state, original);
    return state;
  }

  it.each([
    ["config.set", "form"],
    ["config.set", "raw"],
    ["config.apply", "form"],
    ["config.apply", "raw"],
  ] as const)("keeps the original hash for %s after a refresh during a %s edit", async (method, mode) => {
    const refresh = deferredSnapshot();
    const request = vi.fn().mockReturnValueOnce(refresh.promise)
      .mockRejectedValueOnce(new Error("Config changed"));
    const state = connectedState(request);
    state.configFormMode = mode;
    const pending = loadConfig(state);
    if (mode === "form") {
      updateConfigFormValue(state, ["port"], 2);
    } else {
      state.configRaw = '{ "port": 2 }';
      state.configFormDirty = true;
    }
    const raw = state.configRaw;
    refresh.resolve(remote);
    await pending;

    const submit = method === "config.apply" ? applyConfig : saveConfig;
    expect(await submit(state)).toBe(false);
    expect(request).toHaveBeenNthCalledWith(2, method, {
      raw,
      baseHash: "A",
      ...(method === "config.apply" ? { sessionId: "agent:main:session" } : {}),
    });
    expect(state.configRaw).toBe(raw);
    if (mode === "form") expect(state.configForm).toEqual({ port: 2 });
    expect(state.configRawOriginal).toBe(original.raw);
    expect(state.configFormDirty).toBe(true);
    expect(state.lastError).toContain("Config changed");
  });

  it("adopts the new snapshot and hash on a clean refresh", async () => {
    const state = connectedState(vi.fn().mockResolvedValueOnce(remote));
    await loadConfig(state);
    expect(state.configSnapshot?.hash).toBe("B");
    expect(state.configForm).toEqual(remote.config);
    expect(state.configRaw).toBe(remote.raw);
    expect(state.configFormDirty).toBe(false);
  });

  it("does not advance a second edit onto another writer's readback", async () => {
    const readback = deferredSnapshot();
    const request = vi.fn().mockResolvedValueOnce({}).mockReturnValueOnce(readback.promise);
    const state = connectedState(request);
    updateConfigFormValue(state, ["port"], 2);
    const pending = saveConfig(state);
    await Promise.resolve();
    expect(request).toHaveBeenLastCalledWith("config.get", {});
    updateConfigFormValue(state, ["port"], 4);
    readback.resolve(remote);
    await pending;

    expect(state.configFormDirty).toBe(true);
    expect(state.configForm).toEqual({ port: 4 });
    expect(state.configSnapshot?.hash).toBe("A");
    expect(state.configRawOriginal).toBe(original.raw);
  });

  it("uses the confirmed write's hash for the next raw edit despite a late refresh", async () => {
    const refresh = deferredSnapshot();
    const submitted = "{ port: 2 }";
    const request = vi.fn().mockReturnValueOnce(refresh.promise)
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ hash: "saved", raw: submitted, config: { port: 2 } })
      .mockRejectedValueOnce(new Error("Config changed"));
    const state = connectedState(request);
    state.configFormMode = "raw";
    const older = loadConfig(state);
    state.configRaw = submitted;
    state.configFormDirty = true;
    const pending = saveConfig(state);
    state.configRaw = "{ port: 4 }";
    expect(await pending).toBe(true);
    refresh.resolve(remote);
    await older;

    expect(state.configFormDirty).toBe(true);
    expect(state.configRaw).toBe("{ port: 4 }");
    expect(state.configRawOriginal).toBe(submitted);
    expect(state.configSnapshot?.hash).toBe("saved");
    await saveConfig(state);
    expect(request).toHaveBeenLastCalledWith("config.set", { raw: "{ port: 4 }", baseHash: "saved" });
  });

  it.each([
    ["config.set", "form"],
    ["config.set", "raw"],
    ["config.apply", "form"],
    ["config.apply", "raw"],
  ] as const)(
    "advances the base hash for a second edit during %s (%s) when the server stamps meta and redacts/reformats",
    async (method, mode) => {
      const stamped = {
        port: 2,
        auth: { token: "__NEX_REDACTED__" },
        meta: { lastTouchedVersion: "1.0.0", lastTouchedAt: "2026-12-30T06:40:00.000Z" },
      };
      const request = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          path: "/tmp/nex.json",
          config: { port: 2, auth: { token: "__NEX_REDACTED__" } },
        })
        .mockResolvedValueOnce({
          hash: "saved-stamped",
          valid: true,
          raw: `${JSON.stringify(stamped, null, 2)}\n`,
          config: stamped,
        })
        .mockResolvedValueOnce({
          ok: true,
          path: "/tmp/nex.json",
          config: { port: 4, auth: { token: "__NEX_REDACTED__" } },
        })
        .mockResolvedValueOnce({
          hash: "saved-second",
          valid: true,
          raw: '{"port":4}',
          config: { port: 4, auth: { token: "__NEX_REDACTED__" }, meta: { lastTouchedAt: "2026-12-30T06:41:00.000Z" } },
        });
      const state = connectedState(request);
      state.configFormMode = mode;
      const submit = method === "config.apply" ? applyConfig : saveConfig;
      if (mode === "form") {
        updateConfigFormValue(state, ["port"], 2);
      } else {
        // JSON5 with unredacted secret — real server reformats to JSON, redacts, and stamps meta.
        state.configRaw = '{ port: 2, auth: { token: "raw-secret" } }';
        state.configFormDirty = true;
      }
      const pending = submit(state);
      if (mode === "form") {
        updateConfigFormValue(state, ["port"], 4);
      } else {
        state.configRaw = '{ port: 4, auth: { token: "raw-secret" } }';
      }
      expect(await pending).toBe(true);
      expect(state.configFormDirty).toBe(true);
      expect(state.configSnapshot?.hash).toBe("saved-stamped");
      const secondRaw = state.configRaw;
      expect(await submit(state)).toBe(true);
      expect(request).toHaveBeenNthCalledWith(3, method, {
        raw: secondRaw,
        baseHash: "saved-stamped",
        ...(method === "config.apply" ? { sessionId: "agent:main:session" } : {}),
      });
    },
  );

  it.each([
    ["config.set", "form"],
    ["config.set", "raw"],
    ["config.apply", "form"],
    ["config.apply", "raw"],
  ] as const)(
    "uses snapshot.parsed so read-time defaults and path expansion do not block a second edit during %s (%s)",
    async (method, mode) => {
      const parsed = {
        port: 2,
        logging: { file: "~/nex.log" },
        meta: { lastTouchedVersion: "1.0.0", lastTouchedAt: "2026-12-30T06:50:00.000Z" },
      };
      const withDefaults = {
        ...parsed,
        logging: { file: "/Users/operator/nex.log", level: "info" },
        messages: { ackReactionScope: "group-mentions" },
      };
      const request = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          path: "/tmp/nex.json",
          config: { port: 2, logging: { file: "~/nex.log" } },
        })
        .mockResolvedValueOnce({
          hash: "saved-defaults",
          valid: true,
          raw: `${JSON.stringify(parsed, null, 2)}\n`,
          parsed,
          config: withDefaults,
        })
        .mockResolvedValueOnce({ ok: true, path: "/tmp/nex.json", config: { port: 4, logging: { file: "~/nex.log" } } })
        .mockResolvedValueOnce({ hash: "saved-second", valid: true, parsed: { port: 4, logging: { file: "~/nex.log" } }, config: withDefaults });
      const state = connectedState(request);
      state.configFormMode = mode;
      const submit = method === "config.apply" ? applyConfig : saveConfig;
      if (mode === "form") {
        updateConfigFormValue(state, ["port"], 2);
      } else {
        state.configRaw = '{ port: 2, logging: { file: "~/nex.log" } }';
        state.configFormDirty = true;
      }
      const pending = submit(state);
      if (mode === "form") {
        updateConfigFormValue(state, ["port"], 4);
      } else {
        state.configRaw = '{ port: 4, logging: { file: "~/nex.log" } }';
      }
      expect(await pending).toBe(true);
      expect(state.configSnapshot?.hash).toBe("saved-defaults");
      const secondRaw = state.configRaw;
      expect(await submit(state)).toBe(true);
      expect(request).toHaveBeenNthCalledWith(3, method, {
        raw: secondRaw,
        baseHash: "saved-defaults",
        ...(method === "config.apply" ? { sessionId: "agent:main:session" } : {}),
      });
    },
  );

  it("still refuses to advance the base hash when another writer changed a non-stamp field during save", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, config: { port: 2, meta: { custom: "ours" } } })
      .mockResolvedValueOnce({
        hash: "other-writer",
        valid: true,
        raw: '{"port":2,"meta":{"custom":"theirs","lastTouchedAt":"2026-12-30T06:40:00.000Z"}}',
        config: { port: 2, meta: { custom: "theirs", lastTouchedAt: "2026-12-30T06:40:00.000Z" } },
      });
    const state = connectedState(request);
    updateConfigFormValue(state, ["port"], 2);
    const pending = saveConfig(state);
    updateConfigFormValue(state, ["port"], 4);
    expect(await pending).toBe(true);
    expect(state.configFormDirty).toBe(true);
    expect(state.configSnapshot?.hash).toBe("A");
  });
});

describe("applyConfig", () => {
  it("sends config.apply with raw and session id", async () => {
    const request = vi.fn().mockResolvedValue({});
    const state = createState();
    state.connected = true;
    state.client = { request } as unknown as ConfigState["client"];
    state.applySessionKey = "agent:main:whatsapp:dm:+15555550123";
    state.configFormMode = "raw";
    state.configRaw = '{\n  agent: { workspace: "~/nexus" }\n}\n';
    state.configSnapshot = {
      hash: "hash-123",
    };

    await applyConfig(state);

    expect(request).toHaveBeenCalledWith("config.apply", {
      raw: '{\n  agent: { workspace: "~/nexus" }\n}\n',
      baseHash: "hash-123",
      sessionId: "agent:main:whatsapp:dm:+15555550123",
    });
  });
});

describe("runUpdate", () => {
  it("sends update.run with session id", async () => {
    const request = vi.fn().mockResolvedValue({});
    const state = createState();
    state.connected = true;
    state.client = { request } as unknown as ConfigState["client"];
    state.applySessionKey = "agent:main:whatsapp:dm:+15555550123";

    await runUpdate(state);

    expect(request).toHaveBeenCalledWith("update.run", {
      sessionId: "agent:main:whatsapp:dm:+15555550123",
    });
  });
});

it("keeps edits made while applying a config", async () => {
  const state = createState();
  state.connected = true;
  state.configSnapshot = { hash: "before" };
  const request = vi.fn().mockResolvedValueOnce({}).mockResolvedValueOnce({
    hash: "after", config: { port: 1 }, raw: '{"port":1}',
  });
  state.client = { request } as unknown as ConfigState["client"];
  updateConfigFormValue(state, ["port"], 1);
  const pending = applyConfig(state);
  updateConfigFormValue(state, ["port"], 2);
  await pending;
  expect(state.configFormDirty).toBe(true);
  expect(state.configForm).toEqual({ port: 2 });
  expect(state.configSnapshot?.hash).toBe("after");
  expect(state.configApplying).toBe(false);
});

it("does not roll back to an older config response", async () => {
  const state = createState();
  state.connected = true;
  let finish!: (value: unknown) => void;
  const request = vi.fn().mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ hash: "new" });
  state.client = { request } as unknown as ConfigState["client"];
  const old = loadConfig(state);
  await loadConfig(state);
  finish({ hash: "stale" });
  await old;
  expect(state.configSnapshot?.hash).toBe("new");
  expect(state.configLoading).toBe(false);
});
