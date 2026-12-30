import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { buildSandboxBootstrapScript, DockerSandboxProvider } from "./sandbox-provider.js";

const execFile = vi.hoisted(() => vi.fn<(
  file: string, args: string[], options: unknown,
  callback: (error: Error | null, stdout: string, stderr: string) => void,
) => void>());
vi.mock("node:child_process", () => ({ execFile }));

function dockerResult(error: Error | null, stdout = "", stderr = "") {
  execFile.mockImplementationOnce((_file, _args, _options, callback) => callback(error, stdout, stderr));
}

function sandbox() {
  const hostStateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "frontdoor-sandbox-"));
  onTestFinished(() => fs.rmSync(hostStateRoot, { recursive: true, force: true }));
  return new DockerSandboxProvider({
    imageName: "private-image", hostStateRoot, allocatePort: async () => 19123,
  });
}

async function expectDockerFailure(result: Promise<unknown>, operation: string) {
  await expect(result).rejects.toHaveProperty("message", `docker_command_failed:${operation}`);
  await expect(result).rejects.not.toHaveProperty("cause");
}

it.each([
  ["archiveServer", "stop", "", "private-stderr", ""],
  ["restoreServer", "start", "private-stdout", "", ""],
  ["archiveServer", "stop", "", "", "private-message"],
] as const)("%s reports only the failed %s operation (case %#)", async (method, operation, stdout, stderr, message) => {
  dockerResult(new Error(message), stdout, stderr);
  await expectDockerFailure(sandbox()[method]("private-server"), operation);
});

it("keeps local state until Docker removal succeeds", async () => {
  const provider = sandbox();
  const id = "private-server";
  const root = provider.resolveHostServerRoot(id);
  fs.mkdirSync(root);
  const file = path.join(root, "state");
  fs.writeFileSync(file, "retained");

  dockerResult(new Error("private-message"), "private-stdout", "private-stderr");
  await expectDockerFailure(provider.destroyServer(id), "rm");
  expect(fs.readFileSync(file, "utf8")).toBe("retained");

  dockerResult(null);
  await provider.destroyServer(id);
  expect(fs.existsSync(root)).toBe(false);
});

it("discards synchronous command errors", async () => {
  execFile.mockImplementationOnce(() => { throw new Error("private-command"); });
  await expectDockerFailure(sandbox().restoreServer("private-server"), "start");
});

it("ignores pre-launch removal failures and reports only the failed run", async () => {
  dockerResult(new Error("private-rm-error"));
  execFile.mockImplementationOnce((file, args, _options, callback) => {
    callback(new Error(`Command failed: ${file} ${args.join(" ")}`), "", "");
  });
  await expectDockerFailure(sandbox().createServer({
    tenantId: "tenant", planId: "cax11",
    hostedBootstrap: {
      tenantId: "tenant", serverId: "private-server", frontdoorUrl: "https://test.invalid",
      runtimeAuthToken: "fixture", provisionToken: "fixture", runtimeTokenIssuer: "test",
      runtimeTokenSecret: "fixture",
    },
  }), "run");
  expect(execFile.mock.calls.map(([, args]) => args[0])).toEqual(["rm", "run"]);
});

it("reads successful inspect output and maps failed inspection to error status", async () => {
  const provider = sandbox();
  dockerResult(null, ' {"State":{"Status":"running"}}\n', "private-warning");
  dockerResult(new Error("private-message"), "private-stdout", "private-stderr");
  await expect(provider.getServerStatus("private-server")).resolves.toEqual({
    state: "running", privateIp: "127.0.0.1",
  });
  await expect(provider.getServerStatus("private-server")).resolves.toEqual({ state: "error" });
});

function bootstrap(fetch: ReturnType<typeof vi.fn>) {
  vi.useFakeTimers();
  const script = buildSandboxBootstrapScript({
    containerRoot: "/fixture", runtimeContainerPort: 1, runtimeHostPort: 2,
    frontdoorUrl: "https://test.invalid", runtimeAuthToken: "fixture", provisionToken: "fixture",
    runtimeTokenIssuer: "test", runtimeTokenSecret: "fixture", tenantId: "tenant", serverId: "server",
  });
  const source = script.split("node <<'NODE'").at(-1)!.split("\nNODE")[0];
  const error = vi.fn(), exit = vi.fn();
  const result = runInNewContext(source, {
    fetch, Date, setTimeout, clearTimeout, AbortController, Buffer, require: createRequire(import.meta.url),
    process: { env: { RUNTIME_TOKEN_SECRET: "fixture" }, exit }, console: { error },
  });
  return { result, error, exit };
}

afterEach(() => {
  execFile.mockReset();
  vi.useRealTimers();
});

function stall(_url: string, { signal }: { signal: AbortSignal }) {
  return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
}

it("limits hanging health probes to the original minute", async () => {
  const fetch = vi.fn(stall);
  const { result, error, exit } = bootstrap(fetch);
  await vi.advanceTimersByTimeAsync(60_000);
  await result;
  expect(fetch).toHaveBeenCalledTimes(10);
  expect(error).toHaveBeenCalledWith(expect.stringContaining("health_timeout"));
  expect(exit).toHaveBeenCalledWith(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("aborts a hanging callback once and discards the probe body", async () => {
  const cancel = vi.fn(async () => {});
  const fetch = vi.fn(stall).mockResolvedValueOnce({ ok: true, body: { cancel } });
  const { result, error } = bootstrap(fetch);
  await vi.advanceTimersByTimeAsync(30_000);
  await result;
  expect(cancel).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(error).toHaveBeenCalledWith(expect.stringContaining("callback_indeterminate:timeout"));
  expect(vi.getTimerCount()).toBe(0);
});

it.each([200, 409])("disposes health and callback bodies for HTTP %i", async status => {
  const cancel = vi.fn(async () => {});
  const fetch = vi.fn().mockResolvedValueOnce({ ok: false, body: { cancel } })
    .mockResolvedValueOnce({ ok: true, body: { cancel } })
    .mockResolvedValueOnce({ status, ok: status === 200, body: { cancel } });
  const { result, exit } = bootstrap(fetch);
  await vi.advanceTimersByTimeAsync(1000);
  await result;
  expect(cancel).toHaveBeenCalledTimes(3);
  expect(exit).toHaveBeenCalledTimes(status === 200 ? 0 : 1);
  expect(vi.getTimerCount()).toBe(0);
});
