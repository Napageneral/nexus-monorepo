import { expect, it, vi } from "vitest";
import { executeMoonSleepCustomerAgentTurn } from "./moonsleep-customer-agent.js";
import { executeMoonSleepCustomerShopifyPoll } from "./moonsleep-customer-shopify-poll.js";
import { executeMoonSleepCustomerWatch } from "./moonsleep-customer-watch.js";
import type { JobScriptContext } from "./runtime.js";

it.each([
  [executeMoonSleepCustomerWatch, "max_loops", -1],
  [executeMoonSleepCustomerWatch, "max_orders_per_loop", "-2"],
  [executeMoonSleepCustomerWatch, "max_inspects", "Infinity"],
  [executeMoonSleepCustomerWatch, "soft_deadline_ms", "10ms"],
  [executeMoonSleepCustomerWatch, "max_pages", 1.5],
  [executeMoonSleepCustomerShopifyPoll, "pages_per_run", -1],
  [executeMoonSleepCustomerShopifyPoll, "pages_per_run", " "],
  [executeMoonSleepCustomerShopifyPoll, "pages_per_run", Number.MAX_SAFE_INTEGER + 1],
  [executeMoonSleepCustomerShopifyPoll, "soft_deadline_ms", -1],
  [executeMoonSleepCustomerAgentTurn, "reply_wait_ms", "Infinity"],
] as const)("rejects invalid job limits before any runtime calls (%#)", async (run, field, value) => {
  const invoke = vi.fn();
  const ctx = {
    invoke, now: new Date(), input: { mode: "message", message: "Test" },
    job: { config: {
      loop_actor_entity_id: `entity_observed_${"b".repeat(40)}`,
      agent_entity_id: "agent", workspace_id: "workspace", workspace_dir: "/test",
      role_config_id: "role", model_config_id: "model", draft_job_id: "draft",
      [field]: value,
    } },
  } as unknown as JobScriptContext;
  await expect(run(ctx)).rejects.toMatchObject({ message: expect.stringContaining(field), retryable: false });
  expect(invoke).not.toHaveBeenCalled();
});

it("accepts a positive numeric string before calling the runtime", async () => {
  const invoke = vi.fn().mockRejectedValue(new Error("runtime reached"));
  const ctx = {
    invoke, now: new Date(),
    job: { config: { loop_actor_entity_id: `entity_observed_${"b".repeat(40)}`, pages_per_run: " 2 " } },
  } as unknown as JobScriptContext;
  await expect(executeMoonSleepCustomerShopifyPoll(ctx)).rejects.toThrow("runtime reached");
  expect(invoke).toHaveBeenCalled();
});
