import { expect, it, vi } from "vitest";
import { executeMoonSleepCustomerIntake } from "./moonsleep-customer-intake.js";
import type { JobScriptContext } from "./runtime.js";

it("rejects an empty customer intake batch before invoking the runtime", async () => {
  const invoke = vi.fn();
  const ctx: Partial<JobScriptContext> = { input: { events: [] }, invoke };

  await expect(executeMoonSleepCustomerIntake(ctx as JobScriptContext)).rejects.toMatchObject({
    message: "customer intake requires event or events",
    retryable: false,
  });
  expect(invoke).not.toHaveBeenCalled();
});
