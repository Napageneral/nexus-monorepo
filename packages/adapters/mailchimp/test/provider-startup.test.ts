import { expect, it } from "vitest";
import { startProviderStub } from "../src/provider-stub.js";

it("rejects an occupied port without crashing the caller", async () => {
  const fixture = { campaigns: [], messages: [] };
  const first = await startProviderStub(fixture);
  try {
    const port = Number(new URL(first.marketingBaseUrl).port);
    await expect(startProviderStub(fixture, port)).rejects.toMatchObject({ code: "EADDRINUSE" });
  } finally {
    await first.close();
  }
});
