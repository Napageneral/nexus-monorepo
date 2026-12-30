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

const maxBytes = 16 * 1024 * 1024;

it.each([
  [204, null, "application/json", {}],
  [200, "", "application/json", {}],
  [200, "  ", "application/json", {}],
  [200, "<items/>", "application/xml", {
    status: 200, content_type: "application/xml", text: "<items/>",
  }],
  [200, new Uint8Array([0, 255, 128]), "application/octet-stream", {
    status: 200, content_type: "application/octet-stream", size: 3, body_base64: "AP+A",
  }],
] as const)("preserves %i %s (%s)", async (status, body, contentType, expected) => {
  vi.stubGlobal("fetch", () => new Response(body, { status, headers: { "content-type": contentType } }));
  await expect(invoke(new AbortController().signal)).resolves.toEqual(expected);
});

it("decodes split UTF-8 only after reading all decoded bytes", async () => {
  const bytes = Buffer.from('{"name":"🌙"}');
  const response = new Response(new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  }), { headers: {
    "content-type": "application/example+json",
    "content-encoding": "gzip",
    "content-length": String(maxBytes + 1),
  } });
  vi.stubGlobal("fetch", () => response);
  await expect(invoke(new AbortController().signal)).resolves.toEqual({ name: "🌙" });
});

it.each([
  [200, "application/json"],
  [200, "text/plain"],
  [200, "application/octet-stream"],
  [503, "application/json"],
] as const)("accepts exactly 16 MiB before handling %i %s", async (status, contentType) => {
  const body = Buffer.alloc(maxBytes, " ");
  body.write('{"ok":true}');
  const response = new Response(body, { status, headers: { "content-type": contentType } });
  vi.stubGlobal("fetch", () => response);
  const result = invoke(new AbortController().signal);
  if (status === 503) {
    await expect(result).rejects.toThrow(/503.*test.listItems: response body omitted \(16777216 bytes\)$/);
  } else if (contentType === "application/json") {
    await expect(result).resolves.toEqual({ ok: true });
  } else if (contentType === "text/plain") {
    await expect(result).resolves.toHaveProperty("text.length", maxBytes);
  } else {
    await expect(result).resolves.toHaveProperty("body_base64.length", 4 * Math.ceil(maxBytes / 3));
  }
  expect(response.body?.locked).toBe(false);
});

it.each([
  [200, "application/json", false],
  [200, "text/plain", true],
  [200, "application/octet-stream", false],
  [503, "application/json", false],
] as const)("cancels %i %s at byte 16 MiB + 1 without retrying or leaking content", async (
  status, contentType, singleChunk,
) => {
  const body = Buffer.alloc(maxBytes + 1, " ");
  body.write('{"token":"private-🌙"}');
  const chunks = singleChunk ? [body] : [body.subarray(0, maxBytes), body.subarray(maxBytes)];
  const cancel = vi.fn(async () => { throw new Error("private cancellation detail"); });
  const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
    const chunk = chunks.shift();
    if (!chunk) throw new Error("read past overflow");
    controller.enqueue(chunk);
  });
  const response = new Response(new ReadableStream({ pull, cancel }, { highWaterMark: 0 }), {
    status, statusText: "private reason", headers: {
      "content-type": contentType,
      ...(contentType === "application/json" ? { "content-length": "1" } : {}),
    },
  });
  const fetch = vi.fn(() => response);
  vi.stubGlobal("fetch", fetch);
  await expect(invoke(new AbortController().signal)).rejects.toMatchObject({
    message: `OpenAPI response (${status}) for test.listItems exceeds ${maxBytes} bytes`,
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(pull).toHaveBeenCalledTimes(singleChunk ? 1 : 2);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(response.body?.locked).toBe(false);
});

it.each(["caller", "deadline"])("cancels a pending read on %s abort with its original reason", async (source) => {
  const caller = new AbortController();
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  const reason = new Error(source);
  const cancel = vi.fn();
  let started = false;
  const response = new Response(new ReadableStream({
    pull(controller) {
      if (!started) {
        started = true;
        controller.enqueue(Buffer.from("partial"));
        return;
      }
      (source === "caller" ? caller : deadline).abort(reason);
    },
    cancel,
  }, { highWaterMark: 0 }), { headers: { "content-type": "text/plain" } });
  vi.stubGlobal("fetch", () => response);
  await expect(invoke(caller.signal)).rejects.toBe(reason);
  expect(cancel).toHaveBeenCalledWith(reason);
  expect(response.body?.locked).toBe(false);
});
