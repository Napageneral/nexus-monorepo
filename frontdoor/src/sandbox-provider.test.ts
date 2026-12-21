import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";
import { buildSandboxBootstrapScript } from "./sandbox-provider.js";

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

afterEach(() => vi.useRealTimers());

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
