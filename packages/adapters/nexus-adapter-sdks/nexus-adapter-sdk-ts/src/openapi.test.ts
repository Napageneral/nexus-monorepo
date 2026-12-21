import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createAdapterLogger } from "./logger.js";
import { createOpenApiMethods } from "./openapi.js";

function invoke(signal: AbortSignal) {
  const root = mkdtempSync(join(tmpdir(), "sdk-openapi-"));
  try {
    writeFileSync(join(root, "api.json"), JSON.stringify({
      paths: { "/items": { get: { operationId: "listItems" } } },
    }));
    const [method] = Object.values(createOpenApiMethods({
      packageRootDir: root,
      document: "api.json",
      namespace: "test",
      resolveBaseUrl: () => "https://example.invalid",
    }));
    return method.handler({
      signal, runtime: null, client: undefined, log: createAdapterLogger({ verbose: false }),
      stdout: process.stdout, stderr: process.stderr,
    }, {});
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(["caller", "deadline"])("keeps %s cancellation active while reading an error body", async (source) => {
  const caller = new AbortController();
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  const reason = new Error(source);
  vi.stubGlobal("fetch", (_url: URL, init: RequestInit) => new Response(new ReadableStream({
    pull(controller) {
      (source === "caller" ? caller : deadline).abort(reason);
      if (init.signal?.aborted) controller.error(init.signal.reason);
      else controller.close();
    },
  }, { highWaterMark: 0 }), { status: 503, headers: { "content-type": "text/plain" } }));
  await expect(invoke(caller.signal)).rejects.toBe(reason);
  expect(timeout).toHaveBeenCalledWith(60_000);
});

it("consumes the error response and preserves provider details", async () => {
  const response = Response.json({ error: "quota" }, { status: 429 });
  vi.stubGlobal("fetch", () => response);
  await expect(invoke(new AbortController().signal)).rejects.toThrow(/429.*quota/);
  expect(response.bodyUsed).toBe(true);
});
