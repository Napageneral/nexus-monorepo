import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  installPackageViaRuntimeHttp, installPackageViaSSH, scpFile,
  uninstallPackageViaRuntimeHttp, uninstallPackageViaSSH, upgradePackageViaRuntimeHttp, upgradePackageViaSSH,
} from "./ssh-helper.js";

vi.mock("ssh2", () => ({
  Client: class extends EventEmitter {
    connect() { this.emit("ready"); }
    end() {}
    exec(_command: string, callback: (error: null, stream: EventEmitter) => void) {
      const stream = Object.assign(new EventEmitter(), { stderr: new EventEmitter() });
      callback(null, stream);
      stream.emit("close", 0);
    }
    sftp(callback: (error: null, session: object) => void) {
      callback(null, { end() {}, fastPut(_a: string, _b: string, done: () => void) { done(); } });
    }
  },
}));

const target = {
  packageId: "fixture", runtimeBearerToken: "fixture", host: "test.invalid", runtimePort: 1,
  privateKeyPath: import.meta.filename, localTarballPath: import.meta.filename,
  runtimeUrl: "http://test.invalid", version: "1", targetVersion: "2",
  kind: "app",
} as const;
let scratch: string | undefined;
afterEach(() => {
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
