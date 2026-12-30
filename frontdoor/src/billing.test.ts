import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCheckoutSession, createCreditDepositSession } from "./billing.js";
import type { FrontdoorConfig } from "./types.js";

function create(operation: string, provider = "stripe") {
  const config = {
    baseUrl: "https://test.invalid",
    billing: { provider, stripeSecretKey: "fixture", stripeApiBaseUrl: "https://test.invalid" },
  } as FrontdoorConfig;
  return operation === "checkout"
    ? createCheckoutSession({ config, serverId: "server", priceId: "price" })
    : createCreditDepositSession({ config, accountId: "account", amountCents: 100 });
}

const limit = 1024 * 1024;
const session = { id: "ok", url: "https://test.invalid", expires_at: 123 };
const encoder = new TextEncoder();

describe.each(["checkout", "deposit"])("Stripe %s", operation => {
  const post = vi.fn<typeof fetch>();
  const transportError = new Error(`stripe_${operation}_transport_indeterminate`);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", post.mockReset());
  });

  afterEach(() => {
    try {
      expect(post).toHaveBeenCalledOnce();
      expect(post).toHaveBeenCalledWith(
        "https://test.invalid/v1/checkout/sessions",
        expect.objectContaining({ method: "POST", redirect: "error" }),
      );
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it.each(["headers", "body"])("aborts stalled %s at the POST deadline", async phase => {
    const cancel = vi.fn();
    if (phase === "headers") {
      post.mockImplementationOnce((_url, init) => new Promise<Response>((_resolve, reject) => {
        const signal = init!.signal!;
        signal.addEventListener("abort", () => reject(signal.reason));
      }));
    } else {
      // Even a parseable session is incomplete until the stream closes.
      post.mockResolvedValueOnce(new Response(new ReadableStream({
        start(controller) { controller.enqueue(encoder.encode(JSON.stringify(session))); },
        cancel,
      })));
    }
    const result = expect(create(operation)).rejects.toThrow(new Error(`stripe_${operation}_timeout_indeterminate`));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(post.mock.calls[0][1]?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await result;
    if (phase === "body") expect(cancel).toHaveBeenCalledOnce();
  });

  it("accepts a complete session of exactly 1 MiB", async () => {
    post.mockResolvedValueOnce(new Response(JSON.stringify(session).padEnd(limit), {
      headers: { "Content-Length": String(limit) },
    }));
    await expect(create(operation)).resolves.toEqual({
      provider: "stripe", sessionId: "ok", checkoutUrl: session.url, expiresAtMs: 123_000,
    });
  });

  it("cancels an oversized declared body before reading any bytes", async () => {
    const pull = vi.fn();
    const cancel = vi.fn();
    const stream = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
    post.mockResolvedValueOnce(new Response(stream, { headers: { "Content-Length": String(limit + 1) } }));
    await expect(create(operation)).rejects.toThrow(transportError);
    expect(pull).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each([undefined, "1"])("cancels streamed overflow with Content-Length %s", async length => {
    const cancel = vi.fn();
    const stream = new ReadableStream({
      start(controller) {
        const json = JSON.stringify({ ...session, id: "café" });
        controller.enqueue(encoder.encode(json.padEnd(limit - 1)));
        controller.enqueue(encoder.encode(" "));
      },
      cancel,
    });
    post.mockResolvedValueOnce(new Response(stream, {
      headers: length ? { "Content-Length": length } : undefined,
    }));
    await expect(create(operation)).rejects.toThrow(transportError);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("treats a stream failure after valid JSON as indeterminate", async () => {
    post.mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) { controller.enqueue(encoder.encode(JSON.stringify(session))); },
      pull(controller) { controller.error(new Error("connection lost")); },
    })));
    await expect(create(operation)).rejects.toThrow(transportError);
  });

  it("decodes UTF-8 characters split across chunks", async () => {
    const bytes = encoder.encode(JSON.stringify({ ...session, id: "café" }));
    const split = bytes.indexOf(0xc3) + 1;
    post.mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(0, split));
        controller.enqueue(bytes.subarray(split));
        controller.close();
      },
    })));
    await expect(create(operation)).resolves.toMatchObject({ sessionId: "café" });
  });

  it("keeps private Stripe text and configuration markers out of rejection errors", async () => {
    const message = `private_${operation}_marker_7e23\r\nbilling_unconfigured\nsensitive detail`;
    post.mockResolvedValueOnce(Response.json({ error: { message } }, { status: 400 }));
    await expect(create(operation)).rejects.toThrow(new Error(`stripe_${operation}_failed_400`));
  });

  it.each(["<html>Unavailable</html>", "null", "", null])("reports a 503 for body %j", async body => {
    post.mockResolvedValueOnce(new Response(body, { status: 503 }));
    await expect(create(operation)).rejects.toThrow(new Error(`stripe_${operation}_failed_503`));
  });

  it("cancels a rejected response without reading it or surfacing cancellation errors", async () => {
    const pull = vi.fn();
    const cancel = vi.fn().mockRejectedValue(new Error("cleanup failed"));
    const stream = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
    post.mockResolvedValueOnce(new Response(stream, { status: 400 }));
    await expect(create(operation)).rejects.toThrow(new Error(`stripe_${operation}_failed_400`));
    expect(pull).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each(["null", "[]", "false", "{}", "invalid JSON", ""])("rejects invalid 200 body %j", async body => {
    post.mockResolvedValueOnce(new Response(body));
    await expect(create(operation)).rejects.toThrow(new Error(`stripe_${operation}_invalid_response`));
  });

  it("preserves successful sessions and keeps mock sessions offline", async () => {
    post.mockResolvedValueOnce(Response.json(session));
    await expect(create(operation)).resolves.toMatchObject({ sessionId: "ok" });
    await expect(create(operation, "mock")).resolves.toMatchObject({ provider: "mock" });
  });
});
