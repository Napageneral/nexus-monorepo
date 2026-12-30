import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "ssh2";
import { afterEach, expect, it, vi } from "vitest";
import {
  execCommand, installPackageViaRuntimeHttp, installPackageViaSSH, scpFile,
  uninstallPackageViaRuntimeHttp, uninstallPackageViaSSH, upgradePackageViaRuntimeHttp, upgradePackageViaSSH,
} from "./ssh-helper.js";

vi.mock("ssh2", () => ({
  Client: class extends EventEmitter {
    connect() { this.emit("ready"); }
    end() {}
    exec = exec;
    sftp(callback: (error: null, session: object) => void) {
      callback(null, { end() {}, fastPut(_a: string, _b: string, done: () => void) { done(); } });
    }
  },
}));

class FakeChannel extends EventEmitter {
  stderr = new EventEmitter();
  destroy = vi.fn();
}

type OpenChannel = (error: null, stream: FakeChannel) => void;

function succeed(_command: string, callback: OpenChannel) {
  const stream = new FakeChannel();
  callback(null, stream);
  stream.emit("close", 0);
}

const exec = vi.fn(succeed);

function interceptCommand() {
  const stream = new FakeChannel();
  return new Promise<{ stream: FakeChannel; open: () => void }>(resolve => {
    exec.mockImplementationOnce((_command, callback) => {
      resolve({ stream, open: () => callback(null, stream) });
    });
  });
}

function expectRetired(stream: FakeChannel) {
  expect(stream.listenerCount("close")).toBe(0);
  for (const output of [stream, stream.stderr]) {
    expect(output.listenerCount("data")).toBe(0);
    expect(output.listenerCount("error")).toBe(1); // Only the late-error guard remains.
    output.emit("error", new Error("late error"));
  }
  stream.emit("close", 0);
  expect(stream.destroy).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
}

const target = {
  packageId: "fixture", runtimeBearerToken: "fixture", host: "test.invalid", runtimePort: 1,
  privateKeyPath: import.meta.filename, localTarballPath: import.meta.filename,
  runtimeUrl: "http://test.invalid", version: "1", targetVersion: "2",
  kind: "app",
} as const;
let scratch: string | undefined;
afterEach(() => {
  exec.mockReset();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

for (const send of [
  installPackageViaSSH, upgradePackageViaSSH, uninstallPackageViaSSH,
  installPackageViaRuntimeHttp, upgradePackageViaRuntimeHttp, uninstallPackageViaRuntimeHttp,
]) {
  it.each(["headers", "body", "success", "rejection"])(send.name + " %s", async phase => {
    vi.useFakeTimers();
    scratch = mkdtempSync(join(tmpdir(), "package-staging-"));
    vi.stubEnv("NEXUS_PACKAGE_STAGING_DIR", scratch);
    const cancel = vi.fn();
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const fetch = vi.fn((_url, { signal }) => {
      started();
      if (phase === "headers") {
        return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
      }
      return new Response(new ReadableStream({
        start(controller) {
          signal.addEventListener("abort", () => controller.error(signal.reason));
          if (phase === "rejection") controller.enqueue(new Uint8Array(2048).fill(65));
        },
        cancel,
      }), { status: phase === "success" ? 200 : 500 });
    });
    vi.stubGlobal("fetch", fetch);
    const result = send(target);
    await ready;
    await vi.advanceTimersByTimeAsync(120_000);
    const response = await result;
    expect(fetch).toHaveBeenCalledOnce();
    if (phase === "success" || phase === "rejection") {
      expect(cancel).toHaveBeenCalledOnce();
      expect(response.ok).toBe(phase === "success");
      if (!response.ok) expect(response.detail).toHaveLength(200);
    } else {
      const id = JSON.parse(fetch.mock.calls[0][1].body).operation_id;
      expect(response).toMatchObject({ ok: false, error: expect.stringContaining("indeterminate"), detail: "timeout: " + id });
    }
    expect(vi.getTimerCount()).toBe(0);
  });
}

function mockRuntime() {
  vi.useFakeTimers();
  const fetch = vi.fn(async () => new Response(null));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

for (const step of ["mkdir", "mv"]) {
  it.each([
    [undefined, undefined], [null, undefined], [null, "SIGTERM"], [0, "SIGTERM"], [1, undefined], ["0", undefined],
  ])(`blocks dispatch when ${step} closes with status %s and signal %s`, async (code, signal) => {
    const fetch = mockRuntime();
    if (step === "mv") exec.mockImplementationOnce(succeed);
    const started = interceptCommand();
    const result = installPackageViaSSH({ ...target, username: "operator", retries: 1 });
    const { stream, open } = await started;
    expect(exec.mock.lastCall?.[0]).toContain(`sudo ${step} `);
    open();
    stream.emit("close", code, signal);
    expect(await result).toMatchObject({ ok: false, error: "ssh_delivery_failed" });
    expect(fetch).not.toHaveBeenCalled();
    expectRetired(stream);
  });
}

it.each([0, 1])("enforces a shared 64 KiB SSH output limit with %i extra bytes", async extra => {
  const fetch = mockRuntime();
  const started = interceptCommand();
  const result = installPackageViaSSH({ ...target, username: "operator", retries: 1 });
  const { stream, open } = await started;
  open();
  stream.emit("data", Buffer.alloc(32_768));
  stream.stderr.emit("data", "é".repeat(16_383));
  stream.emit("data", Buffer.from("ab"));
  expect(stream.destroy).not.toHaveBeenCalled();
  if (extra) {
    stream.stderr.emit("data", Buffer.from("!"));
    expect(stream.destroy).toHaveBeenCalledOnce();
  }
  stream.emit("close", 0);
  expect((await result).ok).toBe(extra === 0);
  expect(fetch).toHaveBeenCalledTimes(extra ? 0 : 1);
  expectRetired(stream);
});

it("decodes split UTF-8 output on explicit zero exit", async () => {
  vi.useFakeTimers();
  const started = interceptCommand();
  const result = execCommand({ client: new Client(), command: "fixture" });
  const { stream, open } = await started;
  open();
  const bytes = Buffer.from("🌙");
  stream.emit("data", bytes.subarray(0, 2));
  stream.stderr.emit("data", Buffer.from("warning"));
  stream.emit("data", bytes.subarray(2));
  stream.emit("close", 0);
  expect(await result).toEqual({ code: 0, stdout: "🌙", stderr: "warning" });
  expectRetired(stream);
});

it.each(["stdout", "stderr"])("fails staging on %s error before a late zero exit", async source => {
  const fetch = mockRuntime();
  const started = interceptCommand();
  const result = installPackageViaSSH({ ...target, retries: 1 });
  const { stream, open } = await started;
  open();
  const output = source === "stdout" ? stream : stream.stderr;
  output.emit("error", new Error("secret diagnostics"));
  expectRetired(stream);
  expect(await result).toMatchObject({ ok: false, detail: "Error: ssh_exec_failed" });
  expect(fetch).not.toHaveBeenCalled();
});

it.each(["before", "after"])("retires a channel that opens %s the staging timeout", async timing => {
  const fetch = mockRuntime();
  const started = interceptCommand();
  const result = installPackageViaSSH({ ...target, retries: 1 });
  const { stream, open } = await started;
  if (timing === "before") {
    open();
    stream.stderr.emit("data", Buffer.from("secret diagnostics"));
  }
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await result).toEqual({ ok: false, error: "ssh_delivery_failed", detail: "Error: ssh_exec_timeout" });
  if (timing === "after") open();
  expectRetired(stream);
  expect(fetch).not.toHaveBeenCalled();
});

it("retries a failed staging attempt and dispatches once after explicit zero exits", async () => {
  const fetch = mockRuntime();
  const started = interceptCommand();
  const result = installPackageViaSSH({ ...target, username: "operator", retries: 2 });
  const { stream, open } = await started;
  open();
  stream.emit("close");
  await vi.advanceTimersByTimeAsync(2_000);
  expect(await result).toEqual({ ok: true });
  expect(exec).toHaveBeenCalledTimes(3);
  expect(fetch).toHaveBeenCalledOnce();
  expectRetired(stream);
});

it("requires remote staging before any install or upgrade POST", async () => {
  vi.stubEnv("NEXUS_PACKAGE_STAGING_DIR", undefined);
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  expect(await installPackageViaRuntimeHttp(target)).toMatchObject({
    ok: false, error: "runtime_install_unreachable", detail: "no shared staging root",
  });
  expect(await upgradePackageViaRuntimeHttp(target)).toMatchObject({
    ok: false, error: "runtime_upgrade_unreachable", detail: "no shared staging root",
  });
  expect(fetch).not.toHaveBeenCalled();
});

it("copies into the host mount and posts the runtime path exactly once", async () => {
  scratch = mkdtempSync(join(tmpdir(), "package-staging-"));
  const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => new Response(null));
  vi.stubGlobal("fetch", fetch);
  const result = await installPackageViaRuntimeHttp({
    ...target, stagingHostRoot: scratch, runtimeStagingRoot: "/runtime/staging",
  });
  expect(result.ok).toBe(true);
  expect(fetch).toHaveBeenCalledOnce();
  const body = JSON.parse(String(fetch.mock.calls[0][1].body));
  const relative = `${body.operation_id}/app-fixture-1.tar.gz`;
  expect(body.staged_artifact.server_path).toBe(`/runtime/staging/${relative}`);
  expect(readFileSync(join(scratch, relative))).toEqual(readFileSync(target.localTarballPath));
});

it("closes a stuck SFTP transfer before dispatch", async () => {
  vi.useFakeTimers();
  const destroy = vi.fn();
  const client = { destroy, sftp(callback: (error: null, session: object) => void) {
    callback(null, { fastPut() {} });
  } } as unknown as Parameters<typeof scpFile>[0]["client"];
  const result = expect(scpFile({ client, localPath: "a", remotePath: "b" })).rejects.toThrow("scp_timeout");
  await vi.advanceTimersByTimeAsync(120_000);
  await result;
  expect(destroy).toHaveBeenCalledOnce();
});
