import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import shopifyCustomerIdentityJob from "../jobs/shopify-customer-identity.js";
import shopifyOrderCommerceJob from "../jobs/shopify-order-commerce.js";
import { SHOPIFY_SOURCE_SCHEDULES } from "../jobs/shopify-source-schedules.js";
import {
  buildShopifySourceIdentityObservations,
  configureShopifyProjections,
  configureShopifySourceSchedules,
  projectShopifyCustomerCohort,
  seedShopifySourceIdentities,
  triggerShopifySource,
} from "./index.js";

const SHOPIFY_SOURCE_FAMILIES = [
  "orders.delta",
  "customers.delta",
  "inventory.hot",
  "inventory.reconcile",
  "fulfillment.delta",
  "discounts.delta",
  "finance.transactions",
  "disputes.delta",
  "products.delta",
  "catalog.delta",
  "marketing.delta",
  "payouts.delta",
] as const;

function sourceJobName(family: string): string {
  return `moonsleep-commerce.shopify-source.${family.replaceAll(".", "-")}`;
}

// The runtime's jobs.list and schedules.list: rows in creation order come back
// newest first, 100 unless a limit is given (at most 1,000), and internal
// definitions are dropped after the limit is applied.
function runtimeList(key: "jobs" | "schedules", rows: Array<Record<string, unknown>>) {
  return vi.fn(async (params: Record<string, unknown> = {}) => {
    const limit = Math.max(1, Math.min(1_000, Number(params.limit ?? 100)));
    const offset = Math.max(0, Number(params.offset ?? 0));
    return {
      payload: {
        [key]: rows
          .toReversed()
          .slice(offset, offset + limit)
          .filter((row) => row.internal !== true),
      },
    };
  });
}

// Definitions registered after this app's own, as the moonsleep-site bridge
// timers were from 2026-09-11; one in fifteen is internal.
function newerForeignJobs(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `foreign-job-${index}`,
    name: `moonsleep-site.timer.unit-${index}`,
    status: "active",
    internal: index % 15 === 0,
  }));
}

const PAST_THE_FIRST_PAGE = [
  { limit: 1_000, offset: 0 },
  { limit: 1_000, offset: 1_000 },
  { limit: 1_000, offset: 2_000 },
];

describe("Shopify source schedule configuration", () => {
  function sourceRuntime(afterEnable: () => void = () => {}) {
    const jobs = SHOPIFY_SOURCE_FAMILIES.map((family, index) => ({
      id: `job-${index}`,
      name: sourceJobName(family),
      status: "active",
      config_json: JSON.stringify({ family }),
    }));
    const schedules = SHOPIFY_SOURCE_FAMILIES.map((family, index) => ({
      id: `schedule-${index}`,
      job_definition_id: `job-${index}`,
      name: sourceJobName(family),
      expression: "0 0 1 1 *",
      timezone: "UTC",
      enabled: false,
    }));
    schedules.push({
      id: "foreign-schedule",
      job_definition_id: "foreign-job",
      name: "another-app.critical-schedule",
      expression: "7 * * * * *",
      timezone: "UTC",
      enabled: true,
    });
    const jobsUpdate = vi.fn(async (input: Record<string, unknown>) => {
      const row = jobs.find((entry) => entry.id === input.id)!;
      row.config_json = String(input.config_json);
      return { payload: { job: row } };
    });
    const schedulesById = new Map(schedules.map((row) => [row.id, row]));
    const schedulesUpdate = vi.fn(async (input: Record<string, unknown>) => {
      const row = schedulesById.get(String(input.id))!;
      if (input.expression !== undefined) row.expression = String(input.expression);
      if (input.timezone !== undefined) row.timezone = String(input.timezone);
      if (input.enabled !== undefined) row.enabled = input.enabled === true;
      if (input.enabled === true) afterEnable();
      return { payload: { schedule: row } };
    });
    const nex = {
      jobs: { list: runtimeList("jobs", jobs), update: jobsUpdate },
      schedules: {
        list: runtimeList("schedules", schedules),
        update: schedulesUpdate,
      },
    };
    return { jobs, schedules, jobsUpdate, schedulesUpdate, nex };
  }

  it("plans without mutation and applies only an exact hash-bound family set", async () => {
    const { jobs, schedules, jobsUpdate, schedulesUpdate, nex } = sourceRuntime();
    const enabledFamilies = ["orders.delta", "customers.delta", "inventory.hot"];
    const planned = (await configureShopifySourceSchedules({
      params: { mode: "plan", connection_id: "shopify-primary", enabled_families: enabledFamilies },
      nex,
    } as never)) as Record<string, unknown>;
    expect(planned).toMatchObject({ state: "planned", provider_write_authority: false });
    expect(
      Object.fromEntries(
        (planned.schedules as Array<{ family: string; expression: string }>).map((row) => [
          row.family,
          row.expression,
        ]),
      ),
    ).toEqual(SHOPIFY_SOURCE_SCHEDULES);
    expect(planned.plan_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(jobsUpdate).not.toHaveBeenCalled();
    expect(schedulesUpdate).not.toHaveBeenCalled();

    await expect(
      configureShopifySourceSchedules({
        params: {
          mode: "apply",
          connection_id: "shopify-primary",
          enabled_families: enabledFamilies,
          expected_plan_sha256: "0".repeat(64),
          confirmation: "CONFIGURE_MOONSLEEP_SHOPIFY_SOURCE_SCHEDULES",
        },
        nex,
      } as never),
    ).rejects.toThrow("does not match");
    expect(jobsUpdate).not.toHaveBeenCalled();

    const applied = await configureShopifySourceSchedules({
      params: {
        mode: "apply",
        connection_id: "shopify-primary",
        enabled_families: enabledFamilies,
        expected_plan_sha256: planned.plan_sha256,
        confirmation: "CONFIGURE_MOONSLEEP_SHOPIFY_SOURCE_SCHEDULES",
      },
      nex,
    } as never);
    expect(applied).toMatchObject({ state: "applied", plan_sha256: planned.plan_sha256 });
    expect(jobsUpdate).toHaveBeenCalledTimes(12);
    expect(schedulesUpdate).toHaveBeenCalledTimes(27);
    expect(schedulesUpdate).not.toHaveBeenCalledWith(
      expect.objectContaining({ id: "foreign-schedule" }),
    );
    expect(schedules.find((row) => row.id === "foreign-schedule")?.enabled).toBe(true);
    expect(
      schedules
        .filter((row) => row.enabled === true && row.id !== "foreign-schedule")
        .map((row) => row.name)
        .sort(),
    ).toEqual(enabledFamilies.map(sourceJobName).sort());
    expect(jobs.every((row) => row.config_json.includes('"connection_id":"shopify-primary"'))).toBe(
      true,
    );

    jobsUpdate.mockRejectedValueOnce(new Error("injected job update failure"));
    await expect(
      configureShopifySourceSchedules({
        params: {
          mode: "apply",
          connection_id: "shopify-primary",
          enabled_families: enabledFamilies,
          expected_plan_sha256: planned.plan_sha256,
          confirmation: "CONFIGURE_MOONSLEEP_SHOPIFY_SOURCE_SCHEDULES",
        },
        nex,
      } as never),
    ).rejects.toThrow("injected job update failure");
    expect(
      schedules.filter((row) => row.id !== "foreign-schedule").every((row) => row.enabled === false),
    ).toBe(true);
    expect(schedules.find((row) => row.id === "foreign-schedule")?.enabled).toBe(true);
  });

  async function applyOrders(nex: ReturnType<typeof sourceRuntime>["nex"]) {
    const params = { connection_id: "shopify-primary", enabled_families: ["orders.delta"] };
    const plan = await configureShopifySourceSchedules({
      params: { mode: "plan", ...params }, nex,
    } as never) as Record<string, unknown>;

    return configureShopifySourceSchedules({
      params: {
        mode: "apply",
        ...params,
        expected_plan_sha256: plan.plan_sha256,
        confirmation: "CONFIGURE_MOONSLEEP_SHOPIFY_SOURCE_SCHEDULES",
      },
      nex,
    } as never);
  }

  it("accepts pinned Nex 0/1 schedule flags and refuses invalid flags before disabling work", async () => {
    const numeric = sourceRuntime();
    for (const row of numeric.schedules) Object.assign(row, { enabled: row.enabled ? 1 : 0 });
    numeric.schedulesUpdate.mockImplementation(async (input: Record<string, unknown>) => {
      const row = numeric.schedules.find((entry) => entry.id === input.id)!;
      if (input.expression !== undefined) row.expression = String(input.expression);
      if (input.timezone !== undefined) row.timezone = String(input.timezone);
      if (input.enabled !== undefined) Object.assign(row, { enabled: input.enabled === true ? 1 : 0 });
      return { payload: { schedule: row } };
    });
    await expect(applyOrders(numeric.nex)).resolves.toMatchObject({ state: "applied" });

    const { nex, schedules, jobsUpdate, schedulesUpdate } = sourceRuntime();
    Object.assign(schedules[0]!, { enabled: 2 });
    await expect(applyOrders(nex)).rejects.toThrow("valid enabled flag");
    expect(jobsUpdate).not.toHaveBeenCalled();
    expect(schedulesUpdate).not.toHaveBeenCalled();
  });

  const drift: Array<[string, (runtime: ReturnType<typeof sourceRuntime>) => void]> = [
    ["rebound schedule", ({ schedules }) => { schedules[0]!.job_definition_id = "foreign-job"; }],
    ["changed schedule ID", ({ schedules }) => { schedules[0]!.id = "replacement"; }],
    ["replacement schedule", ({ schedules }) => {
      schedules[0] = { ...schedules[0]!, id: "replacement" };
    }],
    ["replacement job and link", ({ jobs, schedules }) => {
      jobs[0]!.id = schedules[0]!.job_definition_id = "replacement";
    }],
    ["inactive job", ({ jobs }) => { jobs[0]!.status = "inactive"; }],
    ["wrong configuration", ({ jobs }) => { jobs[0]!.config_json = "{}"; }],
    ["wrong cron", ({ schedules }) => { schedules[0]!.expression = "* * * * *"; }],
    ["wrong timezone", ({ schedules }) => { schedules[0]!.timezone = "America/Chicago"; }],
    ["duplicate job", ({ jobs }) => { jobs.push({ ...jobs[0]!, id: "replacement" }); }],
    ["duplicate schedule", ({ schedules }) => {
      schedules.push({ ...schedules[0]!, id: "replacement" });
    }],
    ["absent disabled flag", ({ schedules }) => { Reflect.deleteProperty(schedules[1]!, "enabled"); }],
    ["out-of-range numeric enabled flag", ({ schedules }) => { Object.assign(schedules[0]!, { enabled: 2 }); }],
    ["invalid disabled flag", ({ schedules }) => { Object.assign(schedules[1]!, { enabled: "false" }); }],
    ["failed final list", ({ nex }) => {
      nex.schedules.list.mockRejectedValueOnce(new Error("final list failed"));
    }],
  ];

  it.each(drift)("disables only the bound schedules after %s", async (_, change) => {
    const runtime = sourceRuntime(() => change(runtime));
    const { nex, schedules, schedulesUpdate } = runtime;
    const originals = schedules.slice(0, -1);
    const ids = originals.map((row) => row.id).sort();
    await expect(applyOrders(nex)).rejects.toThrow(/exact readback|missing or duplicated|final list failed/);

    expect(schedulesUpdate).toHaveBeenCalledWith({ id: "schedule-0", enabled: true });
    const rollback = schedulesUpdate.mock.calls.slice(-ids.length).map(([input]) => input);
    expect(rollback.map((input) => input.id).sort()).toEqual(ids);
    expect(originals.every((row) => row.enabled === false)).toBe(true);
    expect(schedules.find((row) => row.id === "foreign-schedule")?.enabled).toBe(true);
    expect(schedulesUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ id: "replacement" }));
  });

  it("surfaces a rejected disable response and still disables the other schedules", async () => {
    const { nex, schedules, schedulesUpdate } = sourceRuntime(() => {
      nex.schedules.list.mockRejectedValueOnce(new Error("final list failed"));
      schedulesUpdate.mockResolvedValueOnce({
        ok: false, error: { message: "schedule disable refused" },
      } as never);
    });
    await expect(applyOrders(nex)).rejects.toMatchObject({
      message: expect.stringContaining("disable rollback failed: schedule disable refused"),
      cause: expect.objectContaining({ message: "final list failed" }),
    });
    expect(schedules[0]!.enabled).toBe(false);
    expect(schedules.at(-1)!.enabled).toBe(true);
  });

  it("configures source schedules that newer definitions pushed past the first page", async () => {
    const foreign = newerForeignJobs(1_050);
    const jobs: Array<Record<string, unknown>> = [
      ...SHOPIFY_SOURCE_FAMILIES.map((family, index) => ({
        id: `job-${index}`,
        name: sourceJobName(family),
        status: "active",
        config_json: JSON.stringify({ family }),
      })),
      ...foreign,
    ];
    const schedules: Array<Record<string, unknown>> = [
      ...SHOPIFY_SOURCE_FAMILIES.map((family, index) => ({
        id: `schedule-${index}`,
        job_definition_id: `job-${index}`,
        name: sourceJobName(family),
        expression: "0 0 1 1 *",
        timezone: "UTC",
        enabled: false,
      })),
      ...foreign.map((job) => ({
        id: job.id.replace("job", "schedule"),
        job_definition_id: job.id,
        name: job.name,
        expression: "0 * * * * *",
        timezone: "UTC",
        enabled: true,
        internal: job.internal,
      })),
    ];
    const jobsList = runtimeList("jobs", jobs);
    const schedulesList = runtimeList("schedules", schedules);
    const nex = {
      jobs: {
        list: jobsList,
        update: vi.fn(async (input: Record<string, unknown>) => {
          const row = jobs.find((entry) => entry.id === input.id)!;
          row.config_json = String(input.config_json);
          return { payload: { job: row } };
        }),
      },
      schedules: {
        list: schedulesList,
        update: vi.fn(async (input: Record<string, unknown>) => {
          const row = schedules.find((entry) => entry.id === input.id)!;
          if (input.expression !== undefined) {
            row.expression = String(input.expression);
          }
          if (input.timezone !== undefined) {
            row.timezone = String(input.timezone);
          }
          if (input.enabled !== undefined) {
            row.enabled = input.enabled === true;
          }
          return { payload: { schedule: row } };
        }),
      },
    };
    const params ={ connection_id: "shopify-primary", enabled_families: ["orders.delta"] };
    const planned = (await configureShopifySourceSchedules({
      params: { mode: "plan", ...params },
      nex,
    } as never)) as Record<string, unknown>;

    await expect(
      configureShopifySourceSchedules({
        params: {
          mode: "apply",
          ...params,
          expected_plan_sha256: planned.plan_sha256,
          confirmation: "CONFIGURE_MOONSLEEP_SHOPIFY_SOURCE_SCHEDULES",
        },
        nex,
      } as never),
    ).resolves.toMatchObject({ state: "applied" });
    expect(
      schedules
        .filter((row) => row.enabled === true && !String(row.id).startsWith("foreign"))
        .map((row) => row.name),
    ).toEqual([sourceJobName("orders.delta")]);
    // The binding read and the exact readback both paged past a short first page.
    expect(jobsList.mock.calls.map((call) => call[0])).toEqual([
      ...PAST_THE_FIRST_PAGE,
      ...PAST_THE_FIRST_PAGE,
    ]);
    expect(schedulesList.mock.calls.map((call) => call[0])).toEqual([
      ...PAST_THE_FIRST_PAGE,
      ...PAST_THE_FIRST_PAGE,
    ]);
  });
});
describe("Shopify durable projection configuration", () => {
  function projectionRuntime(afterEnable: () => void = () => {}) {
    const jobs = [
      {
        id: "job-customer",
        name: "moonsleep-commerce.shopify-customer-identity",
        status: "inactive",
      },
      {
        id: "job-commerce",
        name: "moonsleep-commerce.shopify-order-commerce",
        status: "inactive",
      },
    ];
    const subscriptions = [
      {
        id: "sub-customer",
        job_definition_id: "job-customer",
        event_type: "record.ingested",
        match_json: JSON.stringify({ platform: "shopify", container_id: "customer" }),
        enabled: false,
      },
      {
        id: "sub-order",
        job_definition_id: "job-commerce",
        event_type: "record.ingested",
        match_json: JSON.stringify({ platform: "shopify", container_id: "order" }),
        enabled: false,
      },
      {
        id: "sub-line",
        job_definition_id: "job-commerce",
        event_type: "record.ingested",
        match_json: JSON.stringify({ platform: "shopify", container_id: "line_item" }),
        enabled: false,
      },
    ];
    const jobsById = new Map(jobs.map((row) => [row.id, row]));
    const subscriptionsById = new Map(subscriptions.map((row) => [row.id, row]));
    const jobsUpdate = vi.fn(async (input: Record<string, unknown>) => {
      const row = jobsById.get(String(input.id))!;
      row.status = String(input.status);
      return { payload: { job: row } };
    });
    const subscriptionsUpdate = vi.fn(async (input: Record<string, unknown>) => {
      const row = subscriptionsById.get(String(input.id))!;
      row.enabled = input.enabled === true;
      if (input.id === "sub-line" && row.enabled) afterEnable();
      return { payload: { subscription: row } };
    });
    const nex = {
      jobs: { list: runtimeList("jobs", jobs), update: jobsUpdate },
      events: {
        subscriptions: {
          list: vi.fn(async (input: Record<string, unknown>) => ({
            payload: {
              subscriptions: subscriptions.filter(
                (row) => row.job_definition_id === input.job_definition_id,
              ),
            },
          })),
          update: subscriptionsUpdate,
        },
      },
    };

    return { jobs, subscriptions, jobsUpdate, subscriptionsUpdate, nex };
  }

  it("plans without mutation and atomically enables exact customer and commerce subscriptions", async () => {
    let failSubscription = false;
    const { jobs, subscriptions, jobsUpdate, subscriptionsUpdate, nex } = projectionRuntime(() => {
      if (failSubscription) throw new Error("injected subscription update failure");
    });
    const planned = (await configureShopifyProjections({
      params: {
        mode: "plan",
        enabled_projections: ["customer_identity", "order_commerce"],
      },
      nex,
    } as never)) as Record<string, unknown>;
    expect(planned).toMatchObject({
      state: "planned",
      provider_read_authority: false,
      provider_write_authority: false,
    });
    expect(planned.plan_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(jobsUpdate).not.toHaveBeenCalled();
    expect(subscriptionsUpdate).not.toHaveBeenCalled();

    const applied = await configureShopifyProjections({
      params: {
        mode: "apply",
        enabled_projections: ["customer_identity", "order_commerce"],
        expected_plan_sha256: planned.plan_sha256,
        confirmation: "CONFIGURE_MOONSLEEP_SHOPIFY_PROJECTIONS",
      },
      nex,
    } as never);
    expect(applied).toMatchObject({ state: "applied", plan_sha256: planned.plan_sha256 });
    expect(jobs.every((row) => row.status === "active")).toBe(true);
    expect(subscriptions.every((row) => row.enabled === true)).toBe(true);

    failSubscription = true;
    await expect(
      configureShopifyProjections({
        params: {
          mode: "apply",
          enabled_projections: ["customer_identity", "order_commerce"],
          expected_plan_sha256: planned.plan_sha256,
          confirmation: "CONFIGURE_MOONSLEEP_SHOPIFY_PROJECTIONS",
        },
        nex,
      } as never),
    ).rejects.toThrow("injected subscription update failure");
    expect(jobs.every((row) => row.status === "inactive")).toBe(true);
    expect(subscriptions.every((row) => row.enabled === false)).toBe(true);
  });

  async function applyCommerce(nex: ReturnType<typeof projectionRuntime>["nex"]) {
    const params = { enabled_projections: ["order_commerce"] };
    const plan = await configureShopifyProjections({
      params: { mode: "plan", ...params }, nex,
    } as never) as Record<string, unknown>;
    return configureShopifyProjections({
      params: {
        mode: "apply",
        ...params,
        expected_plan_sha256: plan.plan_sha256,
        confirmation: "CONFIGURE_MOONSLEEP_SHOPIFY_PROJECTIONS",
      },
      nex,
    } as never);
  }

  const drift: Array<[string, (runtime: ReturnType<typeof projectionRuntime>) => void]> = [
    ["changed subscription ID", ({ subscriptions }) => { subscriptions[1]!.id = "replacement"; }],
    ["replacement subscription", ({ subscriptions }) => {
      subscriptions[1] = { ...subscriptions[1]!, id: "replacement" };
    }],
    ["changed filter", ({ subscriptions }) => { subscriptions[1]!.match_json = "{}"; }],
    ["swapped filters", ({ subscriptions }) => {
      const [, order, line] = subscriptions;
      [order!.match_json, line!.match_json] = [line!.match_json, order!.match_json];
    }],
    ["duplicate ID", ({ subscriptions }) => { subscriptions[1]!.id = "sub-line"; }],
    ["wrong event", ({ subscriptions }) => { subscriptions[1]!.event_type = "other"; }],
    ["wrong job in filtered list", ({ nex, subscriptions }) => {
      nex.events.subscriptions.list.mockResolvedValueOnce({
        payload: { subscriptions: [{ ...subscriptions[0]!, job_definition_id: "foreign" }] },
      });
    }],
    ["replacement job", ({ jobs }) => { jobs[1]!.id = "replacement"; }],
    ["duplicate job", ({ jobs }) => { jobs.push({ ...jobs[1]!, id: "replacement" }); }],
    ["unknown inactive status", ({ jobs }) => { jobs[0]!.status = "paused"; }],
    ["missing disabled flag", ({ subscriptions }) => {
      Reflect.deleteProperty(subscriptions[0]!, "enabled");
    }],
    ["out-of-range numeric enabled flag", ({ subscriptions }) => { Object.assign(subscriptions[1]!, { enabled: 2 }); }],
    ["failed final list", ({ nex }) => {
      nex.events.subscriptions.list.mockRejectedValueOnce(new Error("final list failed"));
    }],
  ];

  it.each(drift)("disables only the bound projections after %s", async (_, change) => {
    const runtime = projectionRuntime(() => change(runtime));
    const { nex, jobs, subscriptions, jobsUpdate, subscriptionsUpdate } = runtime;
    const originals = subscriptions.slice();
    await expect(applyCommerce(nex)).rejects.toThrow(/exact readback|missing or duplicated|final list failed/);

    expect(subscriptionsUpdate).toHaveBeenCalledWith({ id: "sub-line", enabled: true });
    expect(subscriptionsUpdate.mock.calls.slice(-3).map(([input]) => input)).toEqual([
      { id: "sub-customer", enabled: false },
      { id: "sub-order", enabled: false },
      { id: "sub-line", enabled: false },
    ]);
    expect(jobsUpdate.mock.calls.slice(-2).map(([input]) => input)).toEqual([
      { id: "job-customer", status: "inactive" },
      { id: "job-commerce", status: "inactive" },
    ]);
    expect(jobs.slice(0, 2).every((row) => row.status === "inactive")).toBe(true);
    expect(originals.every((row) => row.enabled === false)).toBe(true);
    if (subscriptions[1] !== originals[1]) expect(subscriptions[1]!.enabled).toBe(true);
    expect(jobsUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ id: "replacement" }));
    expect(subscriptionsUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ id: "replacement" }));
  });

  it("accepts pinned Nex 0/1 subscription flags and refuses invalid flags before disabling work", async () => {
    const numeric = projectionRuntime();
    for (const row of numeric.subscriptions) Object.assign(row, { enabled: row.enabled ? 1 : 0 });
    numeric.subscriptionsUpdate.mockImplementation(async (input: Record<string, unknown>) => {
      const row = numeric.subscriptions.find((entry) => entry.id === input.id)!;
      if (input.enabled !== undefined) Object.assign(row, { enabled: input.enabled === true ? 1 : 0 });
      return { payload: { subscription: row } };
    });
    await expect(applyCommerce(numeric.nex)).resolves.toMatchObject({ state: "applied" });

    const { nex, subscriptions, jobsUpdate, subscriptionsUpdate } = projectionRuntime();
    Object.assign(subscriptions[1]!, { enabled: "true" });
    await expect(applyCommerce(nex)).rejects.toThrow("valid enabled flag");
    expect(jobsUpdate).not.toHaveBeenCalled();
    expect(subscriptionsUpdate).not.toHaveBeenCalled();
  });

  it("surfaces a disable failure with the readback cause and continues rollback", async () => {
    const { nex, subscriptionsUpdate, subscriptions, jobs } = projectionRuntime(() => {
      nex.jobs.list.mockRejectedValueOnce(new Error("final jobs list failed"));
      subscriptionsUpdate.mockRejectedValueOnce(new Error("subscription disable refused"));
    });
    await expect(applyCommerce(nex)).rejects.toMatchObject({
      message: expect.stringContaining("disable rollback failed: subscription disable refused"),
      cause: expect.objectContaining({ message: "final jobs list failed" }),
    });
    expect(jobs.every((row) => row.status === "inactive")).toBe(true);
    expect(subscriptions.every((row) => row.enabled === false)).toBe(true);
  });

  it("rejects drifted subscriptions before mutating jobs", async () => {
    const update = vi.fn();
    const nex = {
      jobs: {
        list: runtimeList("jobs", [
          {
            id: "job-customer",
            name: "moonsleep-commerce.shopify-customer-identity",
            status: "inactive",
          },
          {
            id: "job-commerce",
            name: "moonsleep-commerce.shopify-order-commerce",
            status: "inactive",
          },
        ]),
        update,
      },
      events: {
        subscriptions: {
          list: vi.fn(async (input: Record<string, unknown>) => ({
            payload: {
              subscriptions:
                input.job_definition_id === "job-customer"
                  ? [
                      {
                        id: "sub-customer",
                        job_definition_id: "job-customer",
                        event_type: "record.ingested",
                        match_json: JSON.stringify({ platform: "shopify" }),
                        enabled: false,
                      },
                    ]
                  : [],
            },
          })),
          update: vi.fn(),
        },
      },
    };
    const planned = (await configureShopifyProjections({
      params: { mode: "plan", enabled_projections: ["customer_identity"] },
      nex,
    } as never)) as Record<string, unknown>;
    await expect(
      configureShopifyProjections({
        params: {
          mode: "apply",
          enabled_projections: ["customer_identity"],
          expected_plan_sha256: planned.plan_sha256,
          confirmation: "CONFIGURE_MOONSLEEP_SHOPIFY_PROJECTIONS",
        },
        nex,
      } as never),
    ).rejects.toThrow("subscription contract drifted");
    expect(update).not.toHaveBeenCalled();
  });

  it("configures projections whose jobs newer definitions pushed past the first page", async () => {
    const jobs: Array<Record<string, unknown>> = [
      {
        id: "job-customer",
        name: "moonsleep-commerce.shopify-customer-identity",
        status: "inactive",
      },
      { id: "job-commerce", name: "moonsleep-commerce.shopify-order-commerce", status: "inactive" },
      ...newerForeignJobs(1_050),
    ];
    const subscriptions = [
      ["sub-customer", "job-customer", "customer"],
      ["sub-order", "job-commerce", "order"],
      ["sub-line", "job-commerce", "line_item"],
    ].map(([id, jobDefinitionId, containerId]) => ({
      id,
      job_definition_id: jobDefinitionId,
      event_type: "record.ingested",
      match_json: JSON.stringify({ platform: "shopify", container_id: containerId }),
      enabled: false,
    }));
    const jobsList = runtimeList("jobs", jobs);
    const nex = {
      jobs: {
        list: jobsList,
        update: vi.fn(async (input: Record<string, unknown>) => {
          const row = jobs.find((entry) => entry.id === input.id)!;
          row.status = String(input.status);
          return { payload: { job: row } };
        }),
      },
      events: {
        subscriptions: {
          list: vi.fn(async (input: Record<string, unknown>) => ({
            payload: {
              subscriptions: subscriptions.filter(
                (row) => row.job_definition_id === input.job_definition_id,
              ),
            },
          })),
          update: vi.fn(async (input: Record<string, unknown>) => {
            const row = subscriptions.find((entry) => entry.id === input.id)!;
            row.enabled = input.enabled === true;
            return { payload: { subscription: row } };
          }),
        },
      },
    };
    const planned = (await configureShopifyProjections({
      params: { mode: "plan", enabled_projections: ["order_commerce"] },
      nex,
    } as never)) as Record<string, unknown>;

    await expect(
      configureShopifyProjections({
        params: {
          mode: "apply",
          enabled_projections: ["order_commerce"],
          expected_plan_sha256: planned.plan_sha256,
          confirmation: "CONFIGURE_MOONSLEEP_SHOPIFY_PROJECTIONS",
        },
        nex,
      } as never),
    ).resolves.toMatchObject({ state: "applied" });
    expect(jobs.slice(0, 2).map((row) => row.status)).toEqual(["inactive", "active"]);
    expect(subscriptions.map((row) => row.enabled)).toEqual([false, true, true]);
    expect(jobsList.mock.calls.map((call) => call[0])).toEqual([
      ...PAST_THE_FIRST_PAGE,
      ...PAST_THE_FIRST_PAGE,
    ]);
  });
});

describe("Shopify source manual trigger", () => {
  it("queues only the exact installed active family job with a caller-bound idempotency key", async () => {
    const invoke = vi.fn(async () => ({ payload: { run: { id: "run-1" } } }));
    const ctx = {
      params: {
        family: "orders.delta",
        connection_id: "shopify-primary",
        request_id: "operator:orders:20260722T120000Z",
      },
      nex: {
        jobs: {
          list: runtimeList("jobs", [
            {
              id: "job-orders",
              name: "moonsleep-commerce.shopify-source.orders-delta",
              status: "active",
            },
          ]),
          invoke,
        },
      },
    };
    await expect(triggerShopifySource(ctx as never)).resolves.toMatchObject({
      queued: true,
      family: "orders.delta",
      run_id: "run-1",
      provider_write_authority: false,
    });
    expect(invoke).toHaveBeenCalledWith({
      job_id: "job-orders",
      input: { family: "orders.delta", connection_id: "shopify-primary" },
      trigger_source: "moonsleep-commerce-manual",
      max_attempts: 3,
      idempotency_key: "shopify-source:orders.delta:operator:orders:20260722T120000Z",
    });
  });

  it("finds the source job that newer definitions pushed past the first page", async () => {
    // 2026-09-11 to 2026-10-19 every observation-triggered source run failed
    // "Shopify source job is missing or duplicated": orders-delta, created in
    // July, was no longer on the default jobs.list page.
    const invoke = vi.fn(async () => ({ payload: { run: { id: "run-1" } } }));
    const list = runtimeList("jobs", [
      {
        id: "job-orders",
        name: "moonsleep-commerce.shopify-source.orders-delta",
        status: "active",
      },
      ...newerForeignJobs(1_050),
    ]);

    await expect(
      triggerShopifySource({
        params: {
          family: "orders.delta",
          connection_id: "shopify-primary",
          request_id: "operator:orders:20261019T210000Z",
        },
        nex: { jobs: { list, invoke } },
      } as never),
    ).resolves.toMatchObject({ job_definition_id: "job-orders", run_id: "run-1" });
    expect(list.mock.calls.map((call) => call[0])).toEqual(PAST_THE_FIRST_PAGE);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("queues one immutable observation through the existing source job without a provider call", async () => {
    const invoke = vi.fn(async () => ({ payload: { run: { id: "run-observation-1" } } }));
    const observation = {
      projection_work_id: `channelprojection_${"1".repeat(32)}`,
      observation_receipt_id: `channelobs_${"2".repeat(32)}`,
      projection_target: "nex",
      source_system: "shopify",
      source_account_ref: "moonsleep",
      source_stream: "orders/paid",
      external_receipt_id: "f5d13f46-6d83-4a93-baf8-acdeec37893a",
      semantic_revision_id: "orders/paid:8328002633890:2026-08-22T20:00:00Z",
      raw_body_sha256: "3".repeat(64),
      verification_issuer: "shopify-hmac-sha256",
      verification_receipt_sha256: "4".repeat(64),
      observation_sha256: "5".repeat(64),
      immutable_facts_sha256: "6".repeat(64),
      immutable_facts: {
        id: 8328002633890,
        updated_at: "2026-08-22T20:00:00Z",
        line_items: [{ id: 1, quantity: 1 }],
      },
      business_admission_outcome: "pending",
      accepted_order_receipt_id: null as string | null,
      accepted_order_revision_id: null as string | null,
    };
    const params: {
      family: string;
      connection_id: string;
      observation: typeof observation;
      reissue_of?: string;
    } = { family: "orders.delta", connection_id: "shopify-primary", observation };
    const ctx = {
      params,
      nex: {
        jobs: {
          list: runtimeList("jobs", [
            {
              id: "job-orders",
              name: "moonsleep-commerce.shopify-source.orders-delta",
              status: "active",
            },
          ]),
          invoke,
        },
      },
    };

    await expect(triggerShopifySource(ctx as never)).resolves.toMatchObject({
      queued: true,
      family: "orders.delta",
      request_id: observation.projection_work_id,
      projection_work_id: observation.projection_work_id,
      observation_receipt_id: observation.observation_receipt_id,
      job_definition_id: "job-orders",
      run_id: "run-observation-1",
      provider_write_authority: false,
    });
    const immutableObservation = {
      projection_work_id: observation.projection_work_id,
      observation_receipt_id: observation.observation_receipt_id,
      projection_target: observation.projection_target,
      source_system: observation.source_system,
      source_account_ref: observation.source_account_ref,
      source_stream: observation.source_stream,
      external_receipt_id: observation.external_receipt_id,
      semantic_revision_id: observation.semantic_revision_id,
      raw_body_sha256: observation.raw_body_sha256,
      verification_issuer: observation.verification_issuer,
      verification_receipt_sha256: observation.verification_receipt_sha256,
      observation_sha256: observation.observation_sha256,
      immutable_facts_sha256: observation.immutable_facts_sha256,
      immutable_facts: observation.immutable_facts,
    };
    expect(invoke).toHaveBeenLastCalledWith({
      job_id: "job-orders",
      input: {
        family: "orders.delta",
        connection_id: "shopify-primary",
        observation: immutableObservation,
      },
      trigger_source: "moonsleep-commerce-shopify-observation",
      max_attempts: 3,
      idempotency_key: `shopify-observation:${observation.projection_work_id}`,
    });

    ctx.params.observation = {
      ...observation,
      business_admission_outcome: "accepted",
      accepted_order_receipt_id: "acceptedorderreceipt_" + "7".repeat(32),
      accepted_order_revision_id: "acceptedorderrevision_" + "8".repeat(32),
    };
    await expect(triggerShopifySource(ctx as never)).resolves.toMatchObject({
      run_id: "run-observation-1",
    });
    expect(invoke).toHaveBeenLastCalledWith({
      job_id: "job-orders",
      input: {
        family: "orders.delta",
        connection_id: "shopify-primary",
        observation: immutableObservation,
      },
      trigger_source: "moonsleep-commerce-shopify-observation",
      max_attempts: 3,
      idempotency_key: `shopify-observation:${observation.projection_work_id}`,
    });

    // Re-issue of an abandoned lineage: the dead Run's id joins the key so the
    // runtime mints a new Run instead of replaying the refused envelope.
    const deadRun = "jobrun_aff093b9-b3a0-46af-9754-14a5936ef356";
    ctx.params.reissue_of = deadRun;
    await expect(triggerShopifySource(ctx as never)).resolves.toMatchObject({
      run_id: "run-observation-1",
      reissue_of: deadRun,
    });
    expect(invoke).toHaveBeenLastCalledWith({
      job_id: "job-orders",
      input: {
        family: "orders.delta",
        connection_id: "shopify-primary",
        observation: immutableObservation,
      },
      trigger_source: "moonsleep-commerce-shopify-observation",
      max_attempts: 3,
      idempotency_key: `shopify-observation:${observation.projection_work_id}:reissue:${deadRun}`,
    });
    ctx.params.reissue_of = "not a run id";
    await expect(triggerShopifySource(ctx as never)).rejects.toThrow("reissue_of is malformed");
    delete ctx.params.reissue_of;
  });

  it("rejects an observation whose source stream disagrees with the source family", async () => {
    const invoke = vi.fn();
    await expect(
      triggerShopifySource({
        params: {
          family: "customers.delta",
          connection_id: "shopify-primary",
          observation: {
            projection_work_id: `channelprojection_${"1".repeat(32)}`,
            observation_receipt_id: `channelobs_${"2".repeat(32)}`,
            projection_target: "nex",
            source_system: "shopify",
            source_account_ref: "moonsleep",
            source_stream: "orders/updated",
            external_receipt_id: "receipt-1",
            semantic_revision_id: "orders/updated:1:revision-1",
            raw_body_sha256: "3".repeat(64),
            verification_issuer: "shopify-hmac-sha256",
            verification_receipt_sha256: "4".repeat(64),
            observation_sha256: "5".repeat(64),
            immutable_facts_sha256: "6".repeat(64),
            immutable_facts: { id: 1 },
          },
        },
        nex: { jobs: { list: vi.fn(), invoke } },
      } as never),
    ).rejects.toThrow("source_stream does not match family");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("rejects malformed requests and inactive jobs before queue mutation", async () => {
    const invoke = vi.fn();
    const base = {
      params: {
        family: "customers.delta",
        connection_id: "shopify-primary",
        request_id: "manual-1",
      },
      nex: {
        jobs: {
          list: runtimeList("jobs", [
            {
              id: "job-customers",
              name: "moonsleep-commerce.shopify-source.customers-delta",
              status: "inactive",
            },
          ]),
          invoke,
        },
      },
    };
    await expect(triggerShopifySource(base as never)).rejects.toThrow("not active");
    await expect(
      triggerShopifySource({
        ...base,
        params: { ...base.params, family: "themes.delta" },
      } as never),
    ).rejects.toThrow("not an installed");
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("Shopify source identity seed", () => {
  function sourceIdentityContext(options?: { legacyReceiverEntityId?: string }) {
    const seen = new Set<string>();
    const contactsByAnchor = new Map<
      string,
      {
        id: string;
        platform: string;
        space_id: string;
        contact_id: string;
        canonical_entity_id: string;
      }
    >();
    const anchor = (platform: string, spaceId: string, contactId: string) =>
      `${platform}\n${spaceId}\n${contactId}`;
    if (options?.legacyReceiverEntityId) {
      contactsByAnchor.set(anchor("shopify", "", "shopify-primary"), {
        id: "contact-legacy-shopify-primary",
        platform: "shopify",
        space_id: "",
        contact_id: "shopify-primary",
        canonical_entity_id: options.legacyReceiverEntityId,
      });
    }
    const observe = vi.fn(async (input: Record<string, unknown>) => {
      const observationId = String(input.source_observation_id);
      const role = String(input.entity_type);
      const replayed = seen.has(observationId);
      seen.add(observationId);
      return {
        contact: {
          platform: input.platform,
          space_id: input.space_id,
          contact_id: input.contact_id,
        },
        entity: { id: `entity-${role}` },
        canonical_entity_id: `entity-${role}`,
        created_entity: !replayed,
        created_contact: !replayed,
        replayed,
      };
    });
    const resolveEntity = vi.fn(async ({ entity_id }: { entity_id: string }) => ({
      canonical_id: entity_id,
    }));
    const getEntity = vi.fn(async ({ id }: { id: string }) => ({
      entity: {
        id,
        is_agent: id === "entity_moonsleep_ops",
        deleted_at: null,
      },
    }));
    const list = vi.fn(async ({ entity_id }: { entity_id: string }) => ({
      tags:
        entity_id === "entity-store"
          ? ["Store", "Shopify", "MoonSleep", "Reviewed"]
          : ["Shopify", "Integration", "MoonSleep"],
    }));
    const resolveContact = vi.fn(
      async ({
        platform,
        space_id,
        contact_id,
      }: {
        platform: string;
        space_id: string;
        contact_id: string;
      }) => {
        const contact = contactsByAnchor.get(anchor(platform, space_id, contact_id)) ?? null;
        return { found: contact !== null, contact };
      },
    );
    const createContact = vi.fn(async (input: Record<string, unknown>) => {
      const contact = {
        id: `contact-${contactsByAnchor.size + 1}`,
        platform: String(input.platform),
        space_id: String(input.space_id ?? ""),
        contact_id: String(input.contact_id),
        canonical_entity_id: String(input.entity_id),
      };
      contactsByAnchor.set(anchor(contact.platform, contact.space_id, contact.contact_id), contact);
      return { contact };
    });
    const updateContact = vi.fn(async (input: Record<string, unknown>) => {
      const existing = [...contactsByAnchor.values()].find((contact) => contact.id === input.id);
      if (!existing) throw new Error("missing fixture contact");
      const updated = {
        ...existing,
        id: `${existing.id}-updated`,
        canonical_entity_id: String(input.entity_id),
      };
      contactsByAnchor.set(anchor(updated.platform, updated.space_id, updated.contact_id), updated);
      return { contact: updated };
    });
    return {
      params: {
        shop_domain: "moonsleepco.myshopify.com",
        connection_id: "shopify-primary",
      },
      nex: {
        contacts: {
          observe,
          resolve: resolveContact,
          create: createContact,
          update: updateContact,
        },
        entities: { get: getEntity, resolve: resolveEntity, tags: { list } },
      },
      observe,
      resolveContact,
      createContact,
      updateContact,
    };
  }

  it("creates exact store and integration anchors and replays without duplicate identities", async () => {
    const ctx = sourceIdentityContext();
    const first = await seedShopifySourceIdentities(ctx as never);
    expect(first).toMatchObject({
      state: "succeeded",
      identities_observed: 2,
      created_entities: 2,
      created_contacts: 2,
      replayed: 0,
      receiver_grounding: {
        outcome: "created",
        canonical_entity_id: "entity_moonsleep_ops",
      },
      provider_write_authority: false,
    });
    if (!first || typeof first !== "object" || !("source_identity_contract_sha256" in first)) {
      throw new Error("Missing source identity contract digest");
    }
    const second = await seedShopifySourceIdentities(ctx as never);
    expect(second).toMatchObject({
      state: "succeeded",
      source_identity_contract_sha256: first.source_identity_contract_sha256,
      identities_observed: 2,
      created_entities: 0,
      created_contacts: 0,
      replayed: 2,
      receiver_grounding: {
        outcome: "unchanged",
        canonical_entity_id: "entity_moonsleep_ops",
      },
      provider_write_authority: false,
    });
    expect(ctx.observe).toHaveBeenCalledTimes(4);
    expect(ctx.observe.mock.calls[0]?.[0]).toMatchObject({
      platform: "shopify",
      space_id: "moonsleepco.myshopify.com",
      contact_id: "moonsleepco.myshopify.com",
      entity_type: "store",
    });
    expect(ctx.observe.mock.calls[1]?.[0]).toMatchObject({
      platform: "shopify",
      space_id: "moonsleepco.myshopify.com",
      contact_id: "shopify-primary",
      entity_type: "integration",
    });
    expect(ctx.createContact).toHaveBeenCalledTimes(1);
    expect(ctx.updateContact).not.toHaveBeenCalled();
  });

  it("moves only the legacy local receiver anchor to MoonSleep Ops and replays unchanged", async () => {
    const ctx = sourceIdentityContext({
      legacyReceiverEntityId: "entity-integration",
    });
    await expect(seedShopifySourceIdentities(ctx as never)).resolves.toMatchObject({
      receiver_grounding: {
        outcome: "updated",
        platform: "shopify",
        space_id: "",
        contact_id: "shopify-primary",
        canonical_entity_id: "entity_moonsleep_ops",
      },
    });
    await expect(seedShopifySourceIdentities(ctx as never)).resolves.toMatchObject({
      receiver_grounding: {
        outcome: "unchanged",
        canonical_entity_id: "entity_moonsleep_ops",
      },
    });
    expect(ctx.createContact).not.toHaveBeenCalled();
    expect(ctx.updateContact).toHaveBeenCalledTimes(1);
    expect(ctx.updateContact).toHaveBeenCalledWith({
      id: "contact-legacy-shopify-primary",
      entity_id: "entity_moonsleep_ops",
      contact_name: "MoonSleep Ops",
    });
  });

  it("rejects malformed anchors before the first identity observation", async () => {
    const ctx = sourceIdentityContext();
    for (const params of [
      { shop_domain: "MoonSleepCo.myshopify.com", connection_id: "shopify-primary" },
      { shop_domain: "moonsleep.co", connection_id: "shopify-primary" },
      { shop_domain: "moonsleepco.myshopify.com", connection_id: " shopify-primary" },
      { shop_domain: "moonsleepco.myshopify.com", connection_id: "shopify/primary" },
    ]) {
      await expect(seedShopifySourceIdentities({ ...ctx, params } as never)).rejects.toThrow();
    }
    expect(ctx.observe).not.toHaveBeenCalled();
  });

  it("keeps the source identity observation contract deterministic", () => {
    expect(
      buildShopifySourceIdentityObservations({
        shop_domain: "moonsleepco.myshopify.com",
        connection_id: "shopify-primary",
      }),
    ).toEqual([
      expect.objectContaining({
        role: "store",
        source_observation_id:
          "moonsleep-commerce:shopify-source:store:v1:moonsleepco.myshopify.com",
        observed_at: Date.UTC(2026, 6, 20),
        tags: ["MoonSleep", "Shopify", "Store"],
      }),
      expect.objectContaining({
        role: "integration",
        space_id: "moonsleepco.myshopify.com",
        source_observation_id:
          "moonsleep-commerce:shopify-source:integration:v2:moonsleepco.myshopify.com:shopify-primary",
        observed_at: Date.UTC(2026, 6, 20),
        tags: ["Integration", "MoonSleep", "Shopify"],
      }),
    ]);
  });
});

function customerRecord(recordId: string, customerId: string) {
  const providerObjectJson = JSON.stringify({
    id: customerId,
    displayName: `Customer ${customerId}`,
  });
  return {
    id: recordId,
    record_id: recordId,
    payload_sha256: createHash("sha256").update(`immutable:${recordId}`).digest("hex"),
    platform: "shopify",
    source_record_type: "shopify.customer",
    source_space_id: "moonsleepco.myshopify.com",
    space_id: "moonsleepco.myshopify.com",
    timestamp: 1_784_564_000_000,
    payload: {
      source_metadata: {
        provider_payload: {
          provider_object_json: providerObjectJson,
          provider_object_sha256: createHash("sha256").update(providerObjectJson).digest("hex"),
        },
      },
    },
    metadata: {
      family: "customer",
      row: {
        shop_domain: "moonsleepco.myshopify.com",
        customer_gid: customerId,
      },
      provider_ids: { customer_gid: customerId },
    },
  };
}

function context(recordById: Record<string, ReturnType<typeof customerRecord>>) {
  const seenObservations = new Set<string>();
  const recordsGetMany = vi.fn(async ({ ids }: { ids: string[] }) => ({
    records: ids.map((id) => recordById[id]).filter(Boolean),
  }));
  const observe = vi.fn(async (input: Record<string, unknown>) => {
    const contactId = String(input.contact_id);
    const suffix = contactId.split("/").at(-1);
    const observationId = String(input.source_observation_id);
    const wasSeen = seenObservations.has(observationId);
    seenObservations.add(observationId);
    return {
      entity: { id: `entity-${suffix}` },
      contact: {
        id: `contact-${suffix}`,
        platform: "shopify",
        space_id: input.space_id,
        contact_id: contactId,
      },
      observation: { source_observation_id: observationId },
      canonical_entity_id: `entity-${suffix}`,
      created_entity: !wasSeen,
      created_contact: !wasSeen,
      replayed: wasSeen,
    };
  });
  const profilesList = vi.fn(async () => ({
    items: [
      {
        profile_id: "commerce.customer.reference_fact.v1",
        profile_version: "1.0.0",
        element_type: "fact",
        owner_package: "@moonsleep/continuous-evidence",
        source_manifest_sha256: "4cd81823b8380e5414d278d3f67e89fae037a20f8c31d2df29f33660048bf93c",
        status: "active",
      },
      {
        profile_id: "commerce.customer.current.v1",
        profile_version: "1.0.0",
        element_type: "observation",
        owner_package: "@moonsleep/continuous-evidence",
        source_manifest_sha256: "4cd81823b8380e5414d278d3f67e89fae037a20f8c31d2df29f33660048bf93c",
        status: "active",
      },
    ],
  }));
  const profileRegister = vi.fn(async (input: Record<string, unknown>) => ({
    item: {
      profile_id: input.profileId,
      profile_version: input.profileVersion,
      element_type: input.elementType,
      owner_package: input.ownerPackage,
      source_manifest_sha256: input.sourceManifestSha256,
      status: "active",
    },
    reused: false,
  }));
  const facetsGet = vi.fn(async (input: Record<string, unknown>) => {
    throw new Error(`Facet ${String(input.id)} not found`);
  });
  const semanticsApply = vi.fn(async (input: Record<string, unknown>) => {
    const observations = input.observations as Array<Record<string, unknown>>;
    const objects = input.objects as Array<Record<string, unknown>>;
    return {
      status: "committed",
      actionAuthority: false,
      observations: Object.fromEntries(
        observations.map((item, index) => [
          item.ref,
          { observationId: `observation-${index}`, receiptId: `receipt-${index}`, reused: false },
        ]),
      ),
      objects: Object.fromEntries(
        objects.map((item) => [
          item.ref,
          { objectId: item.id, objectType: "facet_attachment", reused: false },
        ]),
      ),
    };
  });
  return {
    params: { record_ids: Object.keys(recordById) },
    nex: {
      records: { get_many: recordsGetMany },
      contacts: { observe },
      memory: {
        evidence: { profiles: { list: profilesList, register: profileRegister } },
      },
      semantics: { apply: semanticsApply },
      facets: { attachments: { get: facetsGet } },
    },
    recordsGetMany,
    observe,
    semanticsApply,
  };
}

describe("Shopify customer cohort projector", () => {
  const first = customerRecord("record-1", "gid://shopify/Customer/1");
  const second = customerRecord("record-2", "gid://shopify/Customer/2");
  const foreign = customerRecord("record-3", "gid://shopify/Customer/3");
  const both = [first.id, second.id];
  const incomplete = "did not load every immutable Record";
  const unexpected = "returned a duplicate or unexpected Record id";

  it.each([
    ["absent records", [first.id], {}, incomplete],
    ["non-array records", [first.id], { records: first }, incomplete],
    ["short batch", both, { records: [first] }, incomplete],
    ["unsolicited extra record", [first.id], { records: [first, second] }, incomplete],
    ["duplicate ID", both, { records: [first, first] }, unexpected],
    ["foreign ID", both, { records: [first, foreign] }, unexpected],
    ["padded ID", [first.id], { records: [{ ...first, id: " record-1 " }] }, unexpected],
    ["malformed record", both, { records: [first, null] }, "returned a malformed Record"],
    ["missing ID", both, { records: [first, {}] }, "returned a Record without an id"],
  ] as const)("rejects %s before any identity writes", async (_, ids, reply, error) => {
    const ctx = context({});
    await expect(
      projectShopifyCustomerCohort({
        params: { record_ids: ids },
        nex: { ...ctx.nex, records: { get_many: async () => reply } },
      } as never),
    ).rejects.toThrow(new Error(`Shopify customer cohort ${error}`));
    expect(ctx.observe).not.toHaveBeenCalled();
    expect(ctx.semanticsApply).not.toHaveBeenCalled();
  });

  it("validates every record before creating identity observations", async () => {
    const ctx = context({ "record-1": first, "record-2": { ...second, platform: "other" } });

    await expect(projectShopifyCustomerCohort(ctx as never)).rejects.toThrow(
      "only accepts Shopify records",
    );
    expect(ctx.recordsGetMany).toHaveBeenCalledWith({ ids: both });
    expect(ctx.observe).not.toHaveBeenCalled();
    expect(ctx.semanticsApply).not.toHaveBeenCalled();
  });

  it("projects and returns out-of-order replies in request order", async () => {
    const ctx = context({ "record-2": second, "record-1": first });
    ctx.recordsGetMany.mockResolvedValueOnce({ records: [first, second] });

    await expect(projectShopifyCustomerCohort(ctx as never)).resolves.toMatchObject({
      state: "succeeded",
      records_requested: 2,
      records_projected: 2,
      created_entities: 2,
      created_contacts: 2,
      replayed: 0,
      results: [
        { record_id: second.id, contact_id: "contact-2" },
        { record_id: first.id, contact_id: "contact-1" },
      ],
      provider_write_authority: false,
    });
    expect(ctx.recordsGetMany).toHaveBeenCalledWith({ ids: [second.id, first.id] });
    expect(ctx.observe.mock.calls.map(([input]) => input.contact_id)).toEqual([
      "gid://shopify/Customer/2",
      "gid://shopify/Customer/1",
    ]);
    expect(ctx.semanticsApply).toHaveBeenCalledOnce();
    expect((ctx.semanticsApply.mock.calls[0]?.[0].objects as unknown[]).length).toBe(2);
  });

  it("accepts legacy text customers and counts replays without new identities", async () => {
    const legacy = {
      ...first,
      source_record_type: "text",
      provider_account_ref: "shopify-primary",
      provider_record_id: "shopify:shopify-primary:customer:1:revision-1",
      metadata: { ...first.metadata, connection_id: "shopify-primary" },
    };
    const ctx = context({ "record-1": legacy });

    await expect(projectShopifyCustomerCohort(ctx as never)).resolves.toMatchObject({
      created_entities: 1,
      created_contacts: 1,
      replayed: 0,
    });
    await expect(projectShopifyCustomerCohort(ctx as never)).resolves.toMatchObject({
      created_entities: 0,
      created_contacts: 0,
      replayed: 1,
    });
  });

  it("rejects duplicate, untrimmed, empty, and oversized cohorts", async () => {
    const ctx = context({ "record-1": customerRecord("record-1", "gid://shopify/Customer/1") });
    for (const recordIds of [
      [],
      ["record-1", "record-1"],
      [" record-1"],
      ["x".repeat(513)],
      ["é".repeat(257)],
      Array.from({ length: 101 }, (_, index) => `record-${index}`),
    ]) {
      await expect(
        projectShopifyCustomerCohort({ ...ctx, params: { record_ids: recordIds } } as never),
      ).rejects.toThrow();
    }
    expect(ctx.observe).not.toHaveBeenCalled();
  });
});

describe.each([
  {
    name: "customer identity",
    run: shopifyCustomerIdentityJob,
    success: { completed: 1 },
    missing: "Shopify customer identity batch did not load every immutable Record",
  },
  {
    name: "order commerce",
    run: shopifyOrderCommerceJob,
    success: { ignored: 1 },
    missing: "Shopify commerce batch did not load every immutable Record",
  },
  {
    name: "customer cohort",
    run: projectShopifyCustomerCohort,
    success: { records_projected: 1 },
    missing: "Shopify customer cohort did not load every immutable Record",
  },
])("$name records.get_many envelopes", ({ run, success, missing }) => {
  const records = [customerRecord("record-1", "gid://shopify/Customer/1")];

  function project(reply: unknown) {
    const ctx = context({ "record-1": records[0]! });
    return run({
      params: ctx.params,
      input: { events: [{ properties: { record_id: " record-1 " } }] },
      nex: { ...ctx.nex, records: { get_many: async () => reply } },
    } as never);
  }

  it("prefers a populated payload over top-level records", async () => {
    await expect(project({ records: [], payload: { records } })).resolves.toMatchObject(success);
  });

  it.for([{}, null, ["ignored"], "  "])("keeps top-level records for payload %j", async (payload) => {
    await expect(project({ records, payload })).resolves.toMatchObject(success);
  });

  it.for([null, [], "  "])("treats a malformed reply %j as missing records", async (reply) => {
    await expect(project(reply)).rejects.toThrow(new Error(missing));
  });

  it.each([
    [{ message: "  access denied  " }, "access denied"],
    [{ message: "  " }, "Nex operation failed"],
    [{ message: 42 }, "Nex operation failed"],
    [null, "Nex operation failed"],
  ] as const)("rejects ok false before reading records for error %j", async (error, message) => {
    await expect(project({ ok: false, error, payload: { records } })).rejects.toThrow(
      new Error(message),
    );
  });
});
