import { fileURLToPath } from "node:url";
import type { NexClient } from "../../../../../nex/src/runtime/internal-runtime-client.js";
import { asRecord, asString, listEveryPage } from "../jobs/nex-runtime-lists.js";
import { SHOPIFY_SOURCE_SCHEDULES } from "../jobs/shopify-source-schedules.js";

type RuntimeRow = Record<string, unknown>;

const EVENT_TYPE = "record.ingested";
const CUSTOMER_JOB_NAME = "moonsleep-commerce.shopify-customer-identity";
const CUSTOMER_JOB_DESCRIPTION =
  "Observe Shopify customer contacts and verify canonical MoonSleep customer entities";
const DORMANT_JOB_STATUS = "inactive";
const CUSTOMER_JOB_SCRIPT_PATH = fileURLToPath(
  new URL("../jobs/shopify-customer-identity.ts", import.meta.url),
);
const COMMERCE_JOB_NAME = "moonsleep-commerce.shopify-order-commerce";
const COMMERCE_JOB_DESCRIPTION =
  "Project committed Shopify order and line-item revisions into typed commerce state";
const COMMERCE_JOB_SCRIPT_PATH = fileURLToPath(
  new URL("../jobs/shopify-order-commerce.ts", import.meta.url),
);
const SOURCE_JOB_SCRIPT_PATH = fileURLToPath(
  new URL("../jobs/shopify-source-observation.ts", import.meta.url),
);
const PAID_ORDER_EFFECTS_JOB_NAME = "moonsleep-commerce.shopify-paid-order-effects";
const PAID_ORDER_EFFECTS_JOB_SPEC = Object.freeze({
  name: PAID_ORDER_EFFECTS_JOB_NAME,
  description:
    "Reserve provider-write-disabled effect intents for one paid Shopify order work group",
  scriptPath: fileURLToPath(new URL("../jobs/shopify-paid-order-effects.ts", import.meta.url)),
  status: "active",
});
const PROJECTOR_JOB_LANE_ID = "automation";
const SOURCE_JOB_LANE_ID = "adapter_io";
const SOURCE_JOB_TIMEOUT_MS = 15 * 60 * 1000;
const SOURCE_JOB_PROFILE_REVISION_ID = "job_profile_adapter_capture_r1";
const PROJECTOR_JOB_PROFILE_REVISION_ID = "job_profile_adapter_projection_r1";
const PAID_ORDER_EFFECTS_TIMEOUT_MS = 5 * 60 * 1000;
const PAID_ORDER_EFFECTS_PROFILE_REVISION_ID = "job_profile_bulk_compute_r1";
const SOURCE_JOB_RUNTIME_METHOD_ALLOWLIST = JSON.stringify([
  "record.ingest",
  "record.ingest_many",
  "shopify.source.abort",
  "shopify.source.capture",
  "shopify.source.commit",
]);
const CUSTOMER_PROJECTOR_RUNTIME_METHOD_ALLOWLIST = JSON.stringify([
  "contacts.observe",
  "facets.attachments.get",
  "memory.evidence.profiles.list",
  "memory.evidence.profiles.register",
  "records.get",
  "records.get_many",
  "semantics.apply",
]);
const COMMERCE_PROJECTOR_RUNTIME_METHOD_ALLOWLIST = JSON.stringify([
  "commerce.line-items.observe",
  "commerce.line-items.observe_many",
  "commerce.orders.get",
  "commerce.orders.observe",
  "commerce.orders.observe_many",
  "contacts.observe",
  "contacts.resolve",
  "entities.resolve",
  "records.get",
  "records.get_many",
]);
const PAID_ORDER_EFFECTS_RUNTIME_METHOD_ALLOWLIST = JSON.stringify(["jobs.effects.perform"]);
function sourceJob(family: keyof typeof SHOPIFY_SOURCE_SCHEDULES, name: string, description: string) {
  return {
    name,
    description,
    scriptPath: SOURCE_JOB_SCRIPT_PATH,
    status: "active",
    config: { family },
    schedule: { name, expression: SHOPIFY_SOURCE_SCHEDULES[family] },
    matches: [],
  };
}

const JOB_SPECS = Object.freeze([
  {
    name: CUSTOMER_JOB_NAME,
    description: CUSTOMER_JOB_DESCRIPTION,
    scriptPath: CUSTOMER_JOB_SCRIPT_PATH,
    status: DORMANT_JOB_STATUS,
    matches: [{ platform: "shopify", container_id: "customer" }],
  },
  {
    name: COMMERCE_JOB_NAME,
    description: COMMERCE_JOB_DESCRIPTION,
    scriptPath: COMMERCE_JOB_SCRIPT_PATH,
    status: DORMANT_JOB_STATUS,
    matches: [
      { platform: "shopify", container_id: "order" },
      { platform: "shopify", container_id: "line_item" },
    ],
  },
  sourceJob("orders.delta", "moonsleep-commerce.shopify-source.orders-delta",
    "Drain bounded Shopify order delta pages and durably ingest their exact records"),
  sourceJob("customers.delta", "moonsleep-commerce.shopify-source.customers-delta",
    "Capture one bounded Shopify customer delta page and durably ingest its exact records"),
  sourceJob("inventory.hot", "moonsleep-commerce.shopify-source.inventory-hot",
    "Capture bounded current Shopify inventory observations"),
  sourceJob("inventory.reconcile", "moonsleep-commerce.shopify-source.inventory-reconcile",
    "Reconcile the complete Shopify inventory snapshot in bounded provider pages"),
  sourceJob("fulfillment.delta", "moonsleep-commerce.shopify-source.fulfillment-delta",
    "Capture bounded Shopify fulfillment observations"),
  sourceJob("discounts.delta", "moonsleep-commerce.shopify-source.discounts-delta",
    "Capture bounded Shopify discount observations"),
  sourceJob("finance.transactions", "moonsleep-commerce.shopify-source.finance-transactions",
    "Capture bounded Shopify Payments balance transaction observations"),
  sourceJob("disputes.delta", "moonsleep-commerce.shopify-source.disputes-delta",
    "Capture bounded Shopify Payments dispute observations"),
  sourceJob("products.delta", "moonsleep-commerce.shopify-source.products-delta",
    "Capture bounded Shopify product observations"),
  sourceJob("catalog.delta", "moonsleep-commerce.shopify-source.catalog-delta",
    "Capture bounded Shopify collection and catalog observations"),
  sourceJob("marketing.delta", "moonsleep-commerce.shopify-source.marketing-delta",
    "Capture bounded low-priority Shopify marketing observations"),
  sourceJob("payouts.delta", "moonsleep-commerce.shopify-source.payouts-delta",
    "Capture bounded low-priority Shopify Payments payout observations"),
]);
const LEGACY_SHOPIFY_MATCH_JSON = JSON.stringify({ platform: "shopify" });
const SOURCE_CONNECTION_ID_RE = /^[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9])?$/;
type OwnedJobSpec = (typeof JOB_SPECS)[number] | typeof PAID_ORDER_EFFECTS_JOB_SPEC;

function ownedJobSpecs(): readonly OwnedJobSpec[] {
  return [JOB_SPECS[0]!, JOB_SPECS[1]!, PAID_ORDER_EFFECTS_JOB_SPEC, ...JOB_SPECS.slice(2)];
}

function asInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

function unwrapPayload(value: unknown): RuntimeRow {
  const row = asRecord(value);
  const payload = asRecord(row.payload);
  return Object.keys(payload).length > 0 ? payload : row;
}

function sourceJobHasConfiguredConnection(existing: RuntimeRow, expectedFamily: string): boolean {
  let config: RuntimeRow;
  try {
    config = asRecord(JSON.parse(asString(existing.config_json)));
  } catch {
    throw new Error(`MoonSleep commerce source job ${expectedFamily} has invalid config JSON`);
  }
  const keys = Object.keys(config).sort();
  if (asString(config.family) !== expectedFamily) {
    throw new Error(`MoonSleep commerce source job ${expectedFamily} has an unexpected family`);
  }
  if (keys.length === 1 && keys[0] === "family") {
    return false;
  }
  if (
    keys.length !== 2 ||
    keys[0] !== "connection_id" ||
    keys[1] !== "family" ||
    !SOURCE_CONNECTION_ID_RE.test(asString(config.connection_id))
  ) {
    throw new Error(`MoonSleep commerce source job ${expectedFamily} has unexpected config`);
  }
  return true;
}

async function listJobs(runtime: NexClient): Promise<RuntimeRow[]> {
  return listEveryPage("jobs.list", async (page) => unwrapPayload(await runtime.jobs.list(page)));
}

// Validate every owned name before the first write. Ignore duplicates outside this app.
function indexOwnedRows(
  rows: RuntimeRow[],
  names: string[],
  resource: "job" | "schedule",
): Map<string, RuntimeRow> {
  const owned = new Set(names);
  const byName = new Map<string, RuntimeRow>();
  for (const row of rows) {
    const name = asString(row.name);
    if (!owned.has(name)) continue;
    if (byName.has(name)) {
      throw new Error(
        resource === "job"
          ? `MoonSleep commerce job ${name} has duplicate definitions`
          : "MoonSleep commerce source job has duplicate schedules",
      );
    }
    byName.set(name, row);
  }
  return byName;
}

async function listSubscriptions(
  runtime: NexClient,
  jobDefinitionId: string,
): Promise<RuntimeRow[]> {
  const response = asRecord(
    await runtime.events.subscriptions.list({
      event_type: EVENT_TYPE,
      job_definition_id: jobDefinitionId,
    }),
  );
  const payload = "payload" in response ? asRecord(response.payload) : response;
  if (response.ok === false || payload.ok === false || !Array.isArray(payload.subscriptions)) {
    throw new Error("Nex events.subscriptions.list did not return a successful subscriptions list");
  }
  for (const entry of payload.subscriptions) {
    const row = asRecord(entry);
    const prototype = Object.getPrototypeOf(row);
    if ((prototype !== Object.prototype && prototype !== null) || !asString(row.id)) {
      throw new Error("Nex events.subscriptions.list returned an invalid subscription");
    }
    if (row.job_definition_id !== jobDefinitionId || row.event_type !== EVENT_TYPE) {
      throw new Error("Nex events.subscriptions.list returned a subscription for another job or event");
    }
  }
  return payload.subscriptions;
}

async function listSchedules(runtime: NexClient): Promise<RuntimeRow[]> {
  return listEveryPage("schedules.list", async (page) =>
    unwrapPayload(await runtime.schedules.list(page)),
  );
}

function ownedId(response: unknown, key: "job" | "subscription" | "schedule", existingId?: string): string {
  const id = asString(asRecord(unwrapPayload(response)[key]).id);
  if (id) return id;
  if (existingId !== undefined) return existingId;
  const label = key === "schedule" ? "source schedule" : key;
  throw new Error(`MoonSleep commerce ${label} creation did not return an id`);
}

async function ensureJob(
  runtime: NexClient,
  appId: string,
  spec: OwnedJobSpec,
  existing: RuntimeRow | undefined,
  projectorLive = false,
): Promise<string> {
  const isPaidOrderEffects = spec.name === PAID_ORDER_EFFECTS_JOB_NAME;
  const laneId =
    "config" in spec || isPaidOrderEffects ? SOURCE_JOB_LANE_ID : PROJECTOR_JOB_LANE_ID;
  const timeoutMs = isPaidOrderEffects
    ? PAID_ORDER_EFFECTS_TIMEOUT_MS
    : "config" in spec
      ? SOURCE_JOB_TIMEOUT_MS
      : null;
  const executionProfileRevisionId = isPaidOrderEffects
    ? PAID_ORDER_EFFECTS_PROFILE_REVISION_ID
    : "config" in spec
      ? SOURCE_JOB_PROFILE_REVISION_ID
      : PROJECTOR_JOB_PROFILE_REVISION_ID;
  const runtimeMethodAllowlist = isPaidOrderEffects
    ? PAID_ORDER_EFFECTS_RUNTIME_METHOD_ALLOWLIST
    : "config" in spec
      ? SOURCE_JOB_RUNTIME_METHOD_ALLOWLIST
      : spec.name === CUSTOMER_JOB_NAME
        ? CUSTOMER_PROJECTOR_RUNTIME_METHOD_ALLOWLIST
        : COMMERCE_PROJECTOR_RUNTIME_METHOD_ALLOWLIST;
  const settings = {
    ...(laneId ? { lane_id: laneId } : {}),
    ...(timeoutMs !== null ? { timeout_ms: timeoutMs } : {}),
    execution_profile_revision_id: executionProfileRevisionId,
    runtime_method_allowlist: runtimeMethodAllowlist,
  };
  if (existing) {
    const id = asString(existing.id);
    // A projector stays (or comes back) active while it is live: active now, or still carrying an enabled
    // subscription it expects (a deactivate before an upgrade leaves those enabled; Nex sends no event to an
    // inactive job, so the subscription is what says the projector was live).
    const status =
      !("config" in spec) && (asString(existing.status) === "active" || projectorLive)
        ? "active"
        : spec.status;
    const needsUpdate =
      asString(existing.description) !== spec.description ||
      asString(existing.script_path) !== spec.scriptPath ||
      asString(existing.lane_id) !== laneId ||
      (timeoutMs !== null && asInteger(existing.timeout_ms) !== timeoutMs) ||
      asString(existing.execution_profile_revision_id) !== executionProfileRevisionId ||
      asString(existing.runtime_method_allowlist) !== runtimeMethodAllowlist ||
      asString(existing.status) !== status;
    if (!needsUpdate) {
      return id;
    }
    const updated = await runtime.jobs.update({
      id,
      description: spec.description,
      script_path: spec.scriptPath,
      ...settings,
      status,
      created_by: appId,
    });
    return ownedId(updated, "job", id);
  }

  const created = await runtime.jobs.create({
    name: spec.name,
    description: spec.description,
    script_path: spec.scriptPath,
    ...("config" in spec ? { config_json: JSON.stringify(spec.config) } : {}),
    ...settings,
    status: spec.status,
    created_by: appId,
  });
  return ownedId(created, "job");
}

async function ensureSourceSchedule(
  runtime: NexClient,
  jobDefinitionId: string,
  scheduleSpec: { name: string; expression: string },
  existing: RuntimeRow | undefined,
  preserveEnabled: boolean,
): Promise<string> {
  if (existing) {
    if (asString(existing.job_definition_id) !== jobDefinitionId) {
      throw new Error("MoonSleep commerce source schedule is bound to a different job");
    }
    const id = asString(existing.id);
    const existingEnabled = asInteger(existing.enabled);
    if (existingEnabled !== 0 && existingEnabled !== 1) {
      throw new Error("MoonSleep commerce source schedule has an invalid enabled state");
    }
    const enabled = preserveEnabled && existingEnabled === 1;
    if (
      asString(existing.expression) !== scheduleSpec.expression ||
      asString(existing.timezone) !== "UTC" ||
      existingEnabled !== (enabled ? 1 : 0)
    ) {
      const updated = await runtime.schedules.update({
        id,
        expression: scheduleSpec.expression,
        timezone: "UTC",
        enabled,
      });
      return ownedId(updated, "schedule", id);
    }
    return id;
  }
  const created = await runtime.schedules.create({
    job_definition_id: jobDefinitionId,
    name: scheduleSpec.name,
    expression: scheduleSpec.expression,
    timezone: "UTC",
    enabled: false,
  });
  return ownedId(created, "schedule");
}

async function ensureSubscriptions(
  runtime: NexClient,
  jobDefinitionId: string,
  matches: ReadonlyArray<Readonly<Record<string, string>>>,
  projectorLive = false,
  preloadedSubscriptions?: RuntimeRow[],
): Promise<string[]> {
  const subscriptions = preloadedSubscriptions ?? await listSubscriptions(runtime, jobDefinitionId);
  const expectedJson = matches.map((match) => JSON.stringify(match));
  for (const row of subscriptions) {
    const matchJson = asString(row.match_json);
    if (!expectedJson.includes(matchJson)) {
      if (matchJson === LEGACY_SHOPIFY_MATCH_JSON && asInteger(row.enabled) === 0) {
        await runtime.events.subscriptions.delete({ id: asString(row.id) });
        continue;
      }
      throw new Error("MoonSleep commerce job has an unexpected event subscription");
    }
  }

  const ids: string[] = [];
  for (const [index, match] of matches.entries()) {
    const matchesForContract = subscriptions.filter(
      (row) => asString(row.match_json) === expectedJson[index],
    );
    if (matchesForContract.length > 1) {
      throw new Error("MoonSleep commerce job has duplicate event subscriptions");
    }
    const existing = matchesForContract[0];
    if (existing) {
      const id = asString(existing.id);
      // A live projector keeps its subscriptions: production writes every new Shopify order and customer into Nex
      // through them (decided 2026-11-12; the channel-intake worker's own call is the fallback).
      if (asInteger(existing.enabled) !== 0 && !projectorLive) {
        const updated = await runtime.events.subscriptions.update({ id, match, enabled: false });
        ids.push(ownedId(updated, "subscription", id));
      } else {
        ids.push(id);
      }
      continue;
    }
    const created = await runtime.events.subscriptions.create({
      job_definition_id: jobDefinitionId,
      event_type: EVENT_TYPE,
      match,
      enabled: projectorLive,
    });
    ids.push(ownedId(created, "subscription"));
  }
  return ids;
}

// Live: active now, or still carrying an enabled subscription it expects (what a deactivate leaves behind).
async function projectorIsLive(
  runtime: NexClient,
  spec: (typeof JOB_SPECS)[number],
  existing: RuntimeRow | undefined,
  preloadedSubscriptions?: RuntimeRow[],
): Promise<boolean> {
  if (!existing) {
    return false;
  }
  if (asString(existing.status) === "active") {
    return true;
  }
  const expected = spec.matches.map((match) => JSON.stringify(match));
  const subscriptions = preloadedSubscriptions ?? await listSubscriptions(runtime, asString(existing.id));
  return subscriptions.some(
    (row) => expected.includes(asString(row.match_json)) && asInteger(row.enabled) !== 0,
  );
}

export async function ensureMoonSleepCommerceRuntimeWork(params: {
  runtime: NexClient;
  appId: string;
}): Promise<{
  jobDefinitionId: string;
  subscriptionIds: string[];
  commerceJobDefinitionId: string;
  commerceSubscriptionIds: string[];
  paidOrderEffectsJobDefinitionId: string;
  sourceJobDefinitionIds: string[];
  sourceScheduleIds: string[];
}> {
  const [jobs, schedules] = await Promise.all([
    listJobs(params.runtime),
    listSchedules(params.runtime),
  ]);
  const sources = JOB_SPECS.filter((spec) => "schedule" in spec);
  const jobsByName = indexOwnedRows(jobs, ownedJobSpecs().map((spec) => spec.name), "job");
  const schedulesByName = indexOwnedRows(
    schedules,
    sources.map((spec) => spec.schedule.name),
    "schedule",
  );

  const projectorSpecs = [JOB_SPECS[0]!, JOB_SPECS[1]!] as const;
  const existingProjectorSubscriptions = new Map<string, RuntimeRow[]>();
  for (const spec of projectorSpecs) {
    const existing = jobsByName.get(spec.name);
    if (existing) {
      const existingId = asString(existing.id);
      existingProjectorSubscriptions.set(
        existingId,
        await listSubscriptions(params.runtime, existingId),
      );
    }
  }

  async function ensureProjector(spec: (typeof JOB_SPECS)[number]) {
    const existing = jobsByName.get(spec.name);
    const preloaded = existing ? existingProjectorSubscriptions.get(asString(existing.id)) : undefined;
    const live = await projectorIsLive(params.runtime, spec, existing, preloaded);
    const id = await ensureJob(params.runtime, params.appId, spec, existing, live);
    const subscriptions = await ensureSubscriptions(params.runtime, id, spec.matches, live, preloaded);
    return { id, subscriptions };
  }

  const customer = await ensureProjector(projectorSpecs[0]);
  const commerce = await ensureProjector(projectorSpecs[1]);
  const paidOrderEffectsJobDefinitionId = await ensureJob(
    params.runtime,
    params.appId,
    PAID_ORDER_EFFECTS_JOB_SPEC,
    jobsByName.get(PAID_ORDER_EFFECTS_JOB_NAME),
  );
  const sourceJobDefinitionIds: string[] = [];
  const sourceScheduleIds: string[] = [];
  for (const spec of sources) {
    const existing = jobsByName.get(spec.name);
    const preserveEnabled = existing
      ? sourceJobHasConfiguredConnection(existing, spec.config.family)
      : false;
    const jobId = await ensureJob(params.runtime, params.appId, spec, existing);
    sourceJobDefinitionIds.push(jobId);
    sourceScheduleIds.push(
      await ensureSourceSchedule(
        params.runtime,
        jobId,
        spec.schedule,
        schedulesByName.get(spec.schedule.name),
        preserveEnabled,
      ),
    );
  }
  return {
    jobDefinitionId: customer.id,
    subscriptionIds: customer.subscriptions,
    commerceJobDefinitionId: commerce.id,
    commerceSubscriptionIds: commerce.subscriptions,
    paidOrderEffectsJobDefinitionId,
    sourceJobDefinitionIds,
    sourceScheduleIds,
  };
}

export async function disableMoonSleepCommerceRuntimeWork(runtime: NexClient): Promise<void> {
  const jobs = await listJobs(runtime);
  for (const spec of ownedJobSpecs()) {
    const job = jobs.find((row) => asString(row.name) === spec.name);
    if (!job) {
      continue;
    }
    const jobId = asString(job.id);
    // Subscriptions are left as they are: Nex sends no event to an inactive job, and an enabled subscription is how
    // the next release's ensure knows a projector was live and turns it back on (0.3.39).
    if (asString(job.status) !== "inactive") {
      await runtime.jobs.update({ id: jobId, status: "inactive" });
    }
  }
}

export async function removeMoonSleepCommerceRuntimeWork(runtime: NexClient): Promise<void> {
  const jobs = await listJobs(runtime);
  const schedules = await listSchedules(runtime);
  const owned = [];
  for (const spec of ownedJobSpecs()) {
    const job = jobs.find((row) => asString(row.name) === spec.name);
    if (!job) {
      continue;
    }
    const jobId = asString(job.id);
    owned.push({ jobId, subscriptions: await listSubscriptions(runtime, jobId) });
  }
  for (const { jobId, subscriptions } of owned) {
    for (const schedule of schedules) {
      if (asString(schedule.job_definition_id) === jobId) {
        await runtime.schedules.delete({ id: asString(schedule.id) });
      }
    }
    for (const subscription of subscriptions) {
      await runtime.events.subscriptions.delete({ id: asString(subscription.id) });
    }
    await runtime.jobs.delete({ id: jobId });
  }
}
