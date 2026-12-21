import { afterEach, expect, it, vi } from "vitest";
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

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

for (const operation of ["checkout", "deposit"]) {
  it.each(["headers", "body"])(operation + " aborts stalled %s without replay", async phase => {
    vi.useFakeTimers();
    const fetch = vi.fn((_url, { signal }) => {
      const stall = () => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
      });
      return phase === "headers" ? stall() : { ok: true, text: stall };
    });
    vi.stubGlobal("fetch", fetch);
    const result = expect(create(operation)).rejects.toThrow(operation + "_timeout_indeterminate");
    await vi.advanceTimersByTimeAsync(30_000);
    await result;
    expect(fetch).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it(operation + " preserves success, rejection and offline mock behavior", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ id: "ok", url: "https://test.invalid" }))
      .mockResolvedValueOnce(Response.json({ error: { message: "declined" } }, { status: 400 }));
    vi.stubGlobal("fetch", fetch);
    await expect(create(operation)).resolves.toMatchObject({ sessionId: "ok" });
    await expect(create(operation)).rejects.toThrow("declined");
    await expect(create(operation, "mock")).resolves.toMatchObject({ provider: "mock" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
}
