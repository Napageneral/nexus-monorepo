import { getEventListeners } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { AdapterServeSession } from "./serve.js";

describe("adapter input lifetime", () => {
  it("stops on abort without waiting for the next line or closing caller-owned stdin", async () => {
    const stdin = new PassThrough();
    const controller = new AbortController();
    const session = new AdapterServeSession({
      stdin,
      stdout: process.stdout,
      signal: controller.signal,
    });
    const running = session.serve({});
    try {
      expect(stdin.listenerCount("data")).toBe(1);
      controller.abort();
      expect(stdin.listenerCount("data")).toBe(0);
      await running;
      expect(stdin.destroyed).toBe(false);
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    } finally {
      stdin.end();
      await running;
    }
  });

  it.each(["stream", "parse"])("releases the reader on %s failure", async (failure) => {
    const stdin = new PassThrough();
    const controller = new AbortController();
    const session = new AdapterServeSession({
      stdin,
      stdout: process.stdout,
      signal: controller.signal,
    });
    const running = session.serve({});
    if (failure === "stream") {
      stdin.destroy(new Error("input failed"));
      await expect(running).rejects.toThrow("input failed");
    } else {
      stdin.write("invalid\n");
      await expect(running).rejects.toThrow(SyntaxError);
      expect(stdin.destroyed).toBe(false);
      stdin.end();
    }
    expect(stdin.listenerCount("data")).toBe(0);
    expect(stdin.listenerCount("end")).toBe(0);
    expect(stdin.listenerCount("error")).toBe(0);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });
});
