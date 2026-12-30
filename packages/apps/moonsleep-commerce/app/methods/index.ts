import { createHash } from "node:crypto";
import type {
  NexAppMethodContext,
  NexAppMethodHandler,
} from "../../../../../nex/src/runtime/domains/apps/context.js";
import { asRecord, asString, listEveryPage, unwrapPayload } from "../jobs/nex-runtime-lists.js";
import {
  buildShopifyCustomerObservation,
  projectShopifyCustomerIdentities,
} from "../jobs/shopify-customer-identity.js";
import { validateShopifyRecordBatch } from "../jobs/shopify-record-family.js";
import {
  SHOPIFY_SOURCE_SCHEDULES,
  type ShopifySourceFamily,
} from "../jobs/shopify-source-schedules.js";

type RuntimeRow = Record<string, unknown>;

const MAX_COHORT_RECORDS = 100;
const SHOPIFY_SOURCE_IDENTITY_OBSERVED_AT = Date.UTC(2026, 6, 20);
const MOONSLEEP_OPS_ENTITY_ID = "entity_moonsleep_ops";
const SOURCE_JOB_NAMES = Object.freeze(Object.fromEntries(
  Object.keys(SHOPIFY_SOURCE_SCHEDULES).map((family) => [
    family,
    `moonsleep-commerce.shopify-source.${family.replace(".", "-")}`,
  ]),
));
const SOURCE_SCHEDULE_CONFIRMATION = "CONFIGURE_MOONSLEEP_SHOPIFY_SOURCE_SCHEDULES";
const PROJECTION_CONFIRMATION = "CONFIGURE_MOONSLEEP_SHOPIFY_PROJECTIONS";
const PROJECTION_SPECS = Object.freeze({
  customer_identity: {
    job_name: "moonsleep-commerce.shopify-customer-identity",
    matches: [{ platform: "shopify", container_id: "customer" }],
  },
  order_commerce: {
    job_name: "moonsleep-commerce.shopify-order-commerce",
    matches: [
      { platform: "shopify", container_id: "order" },
      { platform: "shopify", container_id: "line_item" },
    ],
  },
});
const SOURCE_REQUEST_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
// A quarantined observation Run whose lineage the intake worker abandoned
// (its copied execution envelope is refused by the current runtime). The
// re-issue folds that run id into the idempotency key so jobs.invoke mints a
// new Run with a fresh envelope instead of replaying the dead one.
const SOURCE_REISSUE_OF_RE = /^jobrun_[a-zA-Z0-9-]{1,80}$/;
const SOURCE_CONNECTION_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const PROJECTION_WORK_ID_RE = /^channelprojection_[0-9a-f]{32}$/;
const OBSERVATION_RECEIPT_ID_RE = /^channelobs_[0-9a-f]{32}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const OBSERVATION_STREAM_FAMILIES = Object.freeze({
  "orders/paid": "orders.delta",
  "orders/updated": "orders.delta",
  "orders/cancelled": "orders.delta",
  "customers/created": "customers.delta",
  "customers/updated": "customers.delta",
});

type ShopifySourceIdentityObservation = {
  role: "store" | "integration";
  platform: "shopify";
  space_id: string;
  contact_id: string;
  source_observation_id: string;
  observed_at: number;
  contact_name: string;
  entity_name: string;
  entity_type: "store" | "integration";
  tags: string[];
};
function requireExactObservationString(row: RuntimeRow, field: string, maximum = 512): string {
  const value = asString(row[field]);
  if (!value || row[field] !== value || Buffer.byteLength(value, "utf8") > maximum) {
    throw new Error(`observation.${field} must be a trimmed non-empty string`);
  }
  return value;
}

function requireShopifyObservation(value: unknown, family: string): RuntimeRow | null {
  if (value === undefined) return null;
  const observation = asRecord(value);
  if (Object.keys(observation).length === 0) {
    throw new Error("observation must be an object");
  }
  const projectionWorkId = requireExactObservationString(observation, "projection_work_id", 50);
  const observationReceiptId = requireExactObservationString(
    observation,
    "observation_receipt_id",
    43,
  );
  if (!PROJECTION_WORK_ID_RE.test(projectionWorkId)) {
    throw new Error("observation.projection_work_id is malformed");
  }
  if (!OBSERVATION_RECEIPT_ID_RE.test(observationReceiptId)) {
    throw new Error("observation.observation_receipt_id is malformed");
  }
  if (requireExactObservationString(observation, "projection_target", 16) !== "nex") {
    throw new Error("observation.projection_target must be nex");
  }
  if (requireExactObservationString(observation, "source_system", 16) !== "shopify") {
    throw new Error("observation.source_system must be shopify");
  }
  if (requireExactObservationString(observation, "source_account_ref", 64) !== "moonsleep") {
    throw new Error("observation.source_account_ref must be moonsleep");
  }
  const sourceStream = requireExactObservationString(observation, "source_stream", 64);
  if (
    OBSERVATION_STREAM_FAMILIES[sourceStream as keyof typeof OBSERVATION_STREAM_FAMILIES] !== family
  ) {
    throw new Error("observation.source_stream does not match family");
  }
  const externalReceiptId = requireExactObservationString(observation, "external_receipt_id");
  const semanticRevisionId = requireExactObservationString(observation, "semantic_revision_id");
  const verificationIssuer = requireExactObservationString(observation, "verification_issuer", 64);
  if (verificationIssuer !== "shopify-hmac-sha256") {
    throw new Error("observation.verification_issuer must be shopify-hmac-sha256");
  }
  const digests: RuntimeRow = {};
  for (const field of [
    "raw_body_sha256",
    "verification_receipt_sha256",
    "observation_sha256",
    "immutable_facts_sha256",
  ]) {
    const digest = requireExactObservationString(observation, field, 64);
    if (!SHA256_RE.test(digest)) {
      throw new Error(`observation.${field} must be a lowercase SHA-256 digest`);
    }
    digests[field] = digest;
  }
  const immutableFacts = asRecord(observation.immutable_facts);
  if (Object.keys(immutableFacts).length === 0) {
    throw new Error("observation.immutable_facts must be a non-empty object");
  }
  return {
    projection_work_id: projectionWorkId,
    observation_receipt_id: observationReceiptId,
    projection_target: "nex",
    source_system: "shopify",
    source_account_ref: "moonsleep",
    source_stream: sourceStream,
    external_receipt_id: externalReceiptId,
    semantic_revision_id: semanticRevisionId,
    raw_body_sha256: digests.raw_body_sha256,
    verification_issuer: verificationIssuer,
    verification_receipt_sha256: digests.verification_receipt_sha256,
    observation_sha256: digests.observation_sha256,
    immutable_facts_sha256: digests.immutable_facts_sha256,
    immutable_facts: immutableFacts,
  };
}

function uniqueNamedRow(rows: RuntimeRow[], name: string, label: string) {
  const matches = rows.filter((row) => asString(row.name) === name);
  if (matches.length !== 1) {
    throw new Error(`${label} is missing or duplicated`);
  }
  return matches[0]!;
}

function listJobs(ctx: NexAppMethodContext): Promise<RuntimeRow[]> {
  return listEveryPage("jobs.list", async (page) => unwrapPayload(await ctx.nex.jobs.list(page)));
}

function listSchedules(ctx: NexAppMethodContext): Promise<RuntimeRow[]> {
  return listEveryPage("schedules.list", async (page) =>
    unwrapPayload(await ctx.nex.schedules.list(page)),
  );
}

function requireCohortRecordIds(params: RuntimeRow): string[] {
  return requireRecordIds(params, MAX_COHORT_RECORDS, false);
}

function requireRecordIds(params: RuntimeRow, maximum: number, requireSorted: boolean): string[] {
  if (!Array.isArray(params.record_ids)) {
    throw new Error("record_ids must be an array");
  }
  if (params.record_ids.length < 1 || params.record_ids.length > maximum) {
    throw new Error(`record_ids must contain between 1 and ${maximum} entries`);
  }
  const ids = params.record_ids.map((value, index) => {
    const id = asString(value);
    if (!id || Buffer.byteLength(id, "utf8") > 512 || value !== id) {
      throw new Error(
        `record_ids[${index}] must be a trimmed non-empty string of at most 512 bytes`,
      );
    }
    return id;
  });
  if (new Set(ids).size !== ids.length) {
    throw new Error("record_ids must be unique");
  }
  if (requireSorted && ids.some((id, index) => index > 0 && ids[index - 1]! >= id)) {
    throw new Error("record_ids must be strictly sorted in ascending lexical order");
  }
  return ids;
}

function requireShopDomain(value: unknown): string {
  const domain = asString(value);
  if (
    value !== domain ||
    domain.length > 255 ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/.test(domain)
  ) {
    throw new Error("shop_domain must be an exact lowercase *.myshopify.com domain");
  }
  return domain;
}

function requireConnectionId(value: unknown): string {
  const connectionId = asString(value);
  if (value !== connectionId || !/^[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9])?$/.test(connectionId)) {
    throw new Error("connection_id must be an exact lowercase Nex connection identifier");
  }
  return connectionId;
}

export function buildShopifySourceIdentityObservations(
  params: RuntimeRow,
): ShopifySourceIdentityObservation[] {
  const shopDomain = requireShopDomain(params.shop_domain);
  const connectionId = requireConnectionId(params.connection_id);
  return (["store", "integration"] as const).map((role) => {
    const store = role === "store";
    const label = store ? "Store" : "Integration";
    const name = `MoonSleep Shopify ${label}`;
    return {
      role,
      platform: "shopify",
      space_id: shopDomain,
      contact_id: store ? shopDomain : connectionId,
      source_observation_id: store
        ? `moonsleep-commerce:shopify-source:store:v1:${shopDomain}`
        : `moonsleep-commerce:shopify-source:integration:v2:${shopDomain}:${connectionId}`,
      observed_at: SHOPIFY_SOURCE_IDENTITY_OBSERVED_AT,
      contact_name: name,
      entity_name: name,
      entity_type: role,
      tags: store ? ["MoonSleep", "Shopify", label] : [label, "MoonSleep", "Shopify"],
    };
  });
}

function shopifySourceIdentityContractSha256(
  observations: readonly ShopifySourceIdentityObservation[],
): string {
  return createHash("sha256").update(JSON.stringify(observations), "utf8").digest("hex");
}

async function ensureShopifyReceiverGrounding(params: {
  client: {
    contacts: {
      resolve: (input: RuntimeRow) => Promise<unknown>;
      create: (input: RuntimeRow) => Promise<unknown>;
      update: (input: RuntimeRow) => Promise<unknown>;
    };
    entities: {
      get: (input: { id: string }) => Promise<unknown>;
      resolve: (input: { entity_id: string }) => Promise<unknown>;
    };
  };
  connectionId: string;
}): Promise<RuntimeRow> {
  const resolution = unwrapPayload(
    await params.client.entities.resolve({ entity_id: MOONSLEEP_OPS_ENTITY_ID }),
  );
  if (asString(resolution.canonical_id) !== MOONSLEEP_OPS_ENTITY_ID) {
    throw new Error("MoonSleep Ops receiver entity is not canonical");
  }
  const entityResult = unwrapPayload(
    await params.client.entities.get({ id: MOONSLEEP_OPS_ENTITY_ID }),
  );
  const entity = asRecord(entityResult.entity);
  if (
    asString(entity.id) !== MOONSLEEP_OPS_ENTITY_ID ||
    entity.is_agent !== true ||
    entity.deleted_at != null
  ) {
    throw new Error("MoonSleep Ops receiver entity is not active");
  }

  const anchor = {
    platform: "shopify",
    space_id: "",
    contact_id: params.connectionId,
  };
  const before = unwrapPayload(await params.client.contacts.resolve(anchor));
  const beforeContact = asRecord(before.contact);
  let outcome = "unchanged";
  if (before.found !== true) {
    const created = unwrapPayload(
      await params.client.contacts.create({
        entity_id: MOONSLEEP_OPS_ENTITY_ID,
        ...anchor,
        contact_name: "MoonSleep Ops",
        origin: "moonsleep-commerce",
      }),
    );
    if (asString(asRecord(created.contact).id) === "") {
      throw new Error("MoonSleep Ops receiver contact was not created");
    }
    outcome = "created";
  } else if (asString(beforeContact.canonical_entity_id) !== MOONSLEEP_OPS_ENTITY_ID) {
    const contactId = asString(beforeContact.id);
    if (!contactId) {
      throw new Error("Shopify receiver contact is missing its row id");
    }
    const updated = unwrapPayload(
      await params.client.contacts.update({
        id: contactId,
        entity_id: MOONSLEEP_OPS_ENTITY_ID,
        contact_name: "MoonSleep Ops",
      }),
    );
    if (asString(asRecord(updated.contact).id) === "") {
      throw new Error("Shopify receiver contact was not updated");
    }
    outcome = "updated";
  }

  const after = unwrapPayload(await params.client.contacts.resolve(anchor));
  const afterContact = asRecord(after.contact);
  if (
    after.found !== true ||
    asString(afterContact.platform) !== anchor.platform ||
    asString(afterContact.space_id) !== anchor.space_id ||
    asString(afterContact.contact_id) !== anchor.contact_id ||
    asString(afterContact.canonical_entity_id) !== MOONSLEEP_OPS_ENTITY_ID
  ) {
    throw new Error("Shopify receiver contact is not grounded to MoonSleep Ops");
  }
  return {
    outcome,
    ...anchor,
    canonical_entity_id: MOONSLEEP_OPS_ENTITY_ID,
  };
}

export const seedShopifySourceIdentities: NexAppMethodHandler = async (ctx) => {
  const observations = buildShopifySourceIdentityObservations(ctx.params);
  const connectionId = requireConnectionId(ctx.params.connection_id);
  const identityClient = ctx.nex as unknown as {
    contacts: {
      observe: (input: RuntimeRow) => Promise<unknown>;
      resolve: (input: RuntimeRow) => Promise<unknown>;
      create: (input: RuntimeRow) => Promise<unknown>;
      update: (input: RuntimeRow) => Promise<unknown>;
    };
    entities: {
      get: (input: { id: string }) => Promise<unknown>;
      resolve: (input: { entity_id: string }) => Promise<unknown>;
      tags: { list: (input: { entity_id: string }) => Promise<unknown> };
    };
  };
  const results: RuntimeRow[] = [];

  for (const observation of observations) {
    const { role, ...input } = observation;
    const observed = unwrapPayload(await identityClient.contacts.observe(input));
    const contact = asRecord(observed.contact);
    const entity = asRecord(observed.entity);
    const observedEntityId = asString(entity.id);
    const canonicalEntityId = asString(observed.canonical_entity_id);
    if (
      asString(contact.platform) !== input.platform ||
      asString(contact.space_id) !== input.space_id ||
      asString(contact.contact_id) !== input.contact_id ||
      !observedEntityId ||
      !canonicalEntityId
    ) {
      throw new Error(`Shopify ${role} identity observation returned an unexpected binding`);
    }
    const resolved = unwrapPayload(
      await identityClient.entities.resolve({ entity_id: observedEntityId }),
    );
    if (asString(resolved.canonical_id) !== canonicalEntityId) {
      throw new Error(`Shopify ${role} identity did not resolve to its observed canonical entity`);
    }
    const listed = unwrapPayload(
      await identityClient.entities.tags.list({ entity_id: canonicalEntityId }),
    );
    const tags = Array.isArray(listed.tags)
      ? listed.tags.map(asString).filter(Boolean).toSorted()
      : [];
    if (!input.tags.every((tag) => tags.includes(tag))) {
      throw new Error(`Shopify ${role} identity is missing a required source tag`);
    }
    results.push({
      role,
      contact_id: input.contact_id,
      space_id: input.space_id,
      source_observation_id: input.source_observation_id,
      observed_entity_id: observedEntityId,
      canonical_entity_id: canonicalEntityId,
      created_entity: observed.created_entity === true,
      created_contact: observed.created_contact === true,
      replayed: observed.replayed === true,
    });
  }

  const receiverGrounding = await ensureShopifyReceiverGrounding({
    client: identityClient,
    connectionId,
  });

  return {
    state: "succeeded",
    source_identity_contract_sha256: shopifySourceIdentityContractSha256(observations),
    identities_observed: results.length,
    created_entities: results.filter((row) => row.created_entity === true).length,
    created_contacts: results.filter((row) => row.created_contact === true).length,
    replayed: results.filter((row) => row.replayed === true).length,
    results,
    receiver_grounding: receiverGrounding,
    provider_write_authority: false,
  };
};

const healthcheck: NexAppMethodHandler = async (ctx) => ({
  status: "ok",
  app: {
    id: ctx.app.id,
    version: ctx.app.version,
  },
  projectors: {
    shopify_source_identity: "available_replay_safe_public_operation",
    shopify_customer_identity: "dormant_ready_full_postgres_activation_gates",
    shopify_customer_cohort: "available_bounded_manual_replay",
    shopify_order_commerce: "available_event_projector",
  },
  provider_write_authority: false,
});

export const triggerShopifySource: NexAppMethodHandler = async (ctx) => {
  const family = asString(ctx.params.family) as ShopifySourceFamily;
  const connectionId = asString(ctx.params.connection_id);
  const jobName = SOURCE_JOB_NAMES[family];
  if (!jobName) {
    throw new Error("family is not an installed Shopify source job");
  }
  if (!SOURCE_CONNECTION_ID_RE.test(connectionId)) {
    throw new Error("connection_id is malformed");
  }
  const observation = requireShopifyObservation(ctx.params.observation, family);
  const projectionWorkId = observation ? asString(observation.projection_work_id) : "";
  const requestId = asString(ctx.params.request_id) || projectionWorkId;
  if (!SOURCE_REQUEST_ID_RE.test(requestId)) {
    throw new Error("request_id is malformed");
  }
  const reissueOf = asString(ctx.params.reissue_of);
  if (reissueOf && !SOURCE_REISSUE_OF_RE.test(reissueOf)) {
    throw new Error("reissue_of is malformed");
  }
  if (reissueOf && !observation) {
    throw new Error("reissue_of requires an observation");
  }
  const job = uniqueNamedRow(await listJobs(ctx), jobName, "Shopify source job");
  if (asString(job.status) !== "active") {
    throw new Error("Shopify source job is not active for manual invocation");
  }
  const jobId = asString(job.id);
  if (!jobId) {
    throw new Error("Shopify source job is missing its id");
  }
  const invoked = unwrapPayload(
    await ctx.nex.jobs.invoke({
      job_id: jobId,
      input: {
        family,
        connection_id: connectionId,
        ...(observation ? { observation } : {}),
      },
      trigger_source: observation
        ? "moonsleep-commerce-shopify-observation"
        : "moonsleep-commerce-manual",
      max_attempts: 3,
      idempotency_key: observation
        ? `shopify-observation:${projectionWorkId}${reissueOf ? `:reissue:${reissueOf}` : ""}`
        : `shopify-source:${family}:${requestId}`,
    }),
  );
  const run = asRecord(invoked.run);
  const runId = asString(run.id);
  if (!runId) {
    throw new Error("Shopify source job invocation did not return a run id");
  }
  return {
    queued: true,
    family,
    connection_id: connectionId,
    request_id: requestId,
    ...(reissueOf ? { reissue_of: reissueOf } : {}),
    ...(observation
      ? {
          projection_work_id: projectionWorkId,
          observation_receipt_id: asString(observation.observation_receipt_id),
        }
      : {}),
    job_definition_id: jobId,
    run_id: runId,
    provider_write_authority: false,
  };
};

function enabledKeys<K extends string>(
  value: unknown,
  field: string,
  installed: { [key in K]: unknown },
  label: string,
): K[] {
  if (!Array.isArray(value)) {
    throw new Error(`${field} must be an array`);
  }
  const keys = value.map((entry, index) => {
    const key = asString(entry) as K;
    if (entry !== key || !installed[key]) {
      throw new Error(`${field}[${index}] is not an installed Shopify ${label}`);
    }
    return key;
  });
  if (new Set(keys).size !== keys.length) {
    throw new Error(`${field} must be unique`);
  }
  return [...keys].sort();
}

function withPlanDigest<T extends object>(plan: T) {
  return {
    ...plan,
    plan_sha256: createHash("sha256").update(JSON.stringify(plan), "utf8").digest("hex"),
  };
}

function configurationId(row: RuntimeRow, label: string): string {
  const id = asString(row.id);
  if (!id || row.id !== id) throw new Error(`${label} is missing a valid id`);
  return id;
}

// Accept Nex boolean (true/false) and pinned SQLite/PG integer (1/0) enabled flags only.
function parseEnabledFlag(value: unknown): boolean | null {
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  return null;
}

function requireEnabledFlag(row: RuntimeRow, label: string): boolean {
  const enabled = parseEnabledFlag(row.enabled);
  if (enabled === null) {
    throw new Error(`${label} must have a valid enabled flag`);
  }
  return enabled;
}

async function rollback(actions: Array<() => Promise<unknown>>, label: string, cause: unknown): Promise<never> {
  const errors: string[] = [];
  for (const action of actions) {
    try {
      await action();
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (errors.length) {
    throw new Error(
      `Shopify ${label} configuration failed and disable rollback failed: ${errors.join("; ")}`,
      { cause },
    );
  }
  throw cause;
}

function sourceSchedulePlan(connectionId: string, enabledFamilies: ShopifySourceFamily[]) {
  const enabled = new Set(enabledFamilies);
  const schedules = (Object.keys(SOURCE_JOB_NAMES) as ShopifySourceFamily[])
    .sort()
    .map((family) => ({
      family,
      job_name: SOURCE_JOB_NAMES[family],
      schedule_name: SOURCE_JOB_NAMES[family],
      expression: SHOPIFY_SOURCE_SCHEDULES[family],
      timezone: "UTC",
      enabled: enabled.has(family),
    }));
  const plan = {
    version: 1,
    connection_id: connectionId,
    enabled_families: enabledFamilies,
    schedules,
    provider_write_authority: false,
  };
  return withPlanDigest(plan);
}

export const configureShopifySourceSchedules: NexAppMethodHandler = async (ctx) => {
  const mode = asString(ctx.params.mode);
  if (mode !== "plan" && mode !== "apply") {
    throw new Error("mode must be plan or apply");
  }
  const connectionId = requireConnectionId(ctx.params.connection_id);
  const enabledFamilies = enabledKeys(
    ctx.params.enabled_families, "enabled_families", SHOPIFY_SOURCE_SCHEDULES, "source family",
  );
  const plan = sourceSchedulePlan(connectionId, enabledFamilies);
  if (mode === "plan") {
    return { state: "planned", ...plan };
  }
  if (asString(ctx.params.expected_plan_sha256) !== plan.plan_sha256) {
    throw new Error("expected_plan_sha256 does not match the exact Shopify source schedule plan");
  }
  if (asString(ctx.params.confirmation) !== SOURCE_SCHEDULE_CONFIRMATION) {
    throw new Error("confirmation does not authorize Shopify source schedule configuration");
  }

  const jobs = await listJobs(ctx);
  const schedules = await listSchedules(ctx);

  const bound = plan.schedules.map((target) => {
    const jobLabel = `Shopify source job ${target.family}`;
    const scheduleLabel = `Shopify source schedule ${target.family}`;
    const job = uniqueNamedRow(jobs, target.job_name, jobLabel);
    const jobId = configurationId(job, jobLabel);
    if (job.status !== "active") {
      throw new Error(`${jobLabel} is not active`);
    }
    const schedule = uniqueNamedRow(schedules, target.schedule_name, scheduleLabel);
    const scheduleId = configurationId(schedule, scheduleLabel);
    requireEnabledFlag(schedule, scheduleLabel);
    if (schedule.job_definition_id !== jobId) {
      throw new Error(`${scheduleLabel} is bound to another job`);
    }
    const config = JSON.stringify({ family: target.family, connection_id: connectionId });
    return { target, jobId, scheduleId, config };
  });
  const disable = bound.map(({ scheduleId }) =>
    async () => unwrapPayload(await ctx.nex.schedules.update({ id: scheduleId, enabled: false })),
  );

  try {
    // Job metadata can change even if activation fails. Only disable the schedules we bound.
    for (const action of disable) await action();
    for (const { target, jobId, scheduleId, config } of bound) {
      unwrapPayload(await ctx.nex.jobs.update({ id: jobId, config_json: config }));
      unwrapPayload(await ctx.nex.schedules.update({
        id: scheduleId,
        expression: target.expression,
        timezone: target.timezone,
        enabled: false,
      }));
    }
    for (const { target, scheduleId } of bound) {
      if (!target.enabled) continue;
      unwrapPayload(await ctx.nex.schedules.update({ id: scheduleId, enabled: true }));
    }

    const jobRows = await listJobs(ctx);
    const scheduleRows = await listSchedules(ctx);
    for (const { target, jobId, scheduleId, config } of bound) {
      const job = uniqueNamedRow(jobRows, target.job_name, `Shopify source job ${target.family}`);
      const schedule = uniqueNamedRow(
        scheduleRows, target.schedule_name, `Shopify source schedule ${target.family}`,
      );
      if (
        job.id !== jobId ||
        job.status !== "active" ||
        job.config_json !== config ||
        schedule.id !== scheduleId ||
        schedule.job_definition_id !== jobId ||
        schedule.expression !== target.expression ||
        schedule.timezone !== target.timezone ||
        parseEnabledFlag(schedule.enabled) !== target.enabled
      ) {
        throw new Error(`Shopify source schedule ${target.family} failed exact readback`);
      }
    }
  } catch (error) {
    return rollback(disable, "source schedule", error);
  }
  return { state: "applied", ...plan };
};

type ShopifyProjection = keyof typeof PROJECTION_SPECS;

async function projectionSubscriptions(ctx: NexAppMethodContext, jobId: string) {
  const listed = unwrapPayload(
    await ctx.nex.events.subscriptions.list({
      event_type: "record.ingested",
      job_definition_id: jobId,
    }),
  );
  return Array.isArray(listed.subscriptions) ? listed.subscriptions.map(asRecord) : [];
}

function projectionPlan(enabledProjections: ShopifyProjection[]) {
  const enabled = new Set(enabledProjections);
  const projections = (Object.keys(PROJECTION_SPECS) as ShopifyProjection[])
    .sort()
    .map((projection) => ({
      projection,
      job_name: PROJECTION_SPECS[projection].job_name,
      matches: PROJECTION_SPECS[projection].matches,
      enabled: enabled.has(projection),
    }));
  const plan = {
    version: 1,
    enabled_projections: enabledProjections,
    projections,
    provider_read_authority: false,
    provider_write_authority: false,
  };
  return withPlanDigest(plan);
}

export const configureShopifyProjections: NexAppMethodHandler = async (ctx) => {
  const mode = asString(ctx.params.mode);
  if (mode !== "plan" && mode !== "apply") {
    throw new Error("mode must be plan or apply");
  }
  const enabledProjections = enabledKeys(
    ctx.params.enabled_projections, "enabled_projections", PROJECTION_SPECS, "projection",
  );
  const plan = projectionPlan(enabledProjections);
  if (mode === "plan") {
    return { state: "planned", ...plan };
  }
  if (asString(ctx.params.expected_plan_sha256) !== plan.plan_sha256) {
    throw new Error("expected_plan_sha256 does not match the exact Shopify projection plan");
  }
  if (asString(ctx.params.confirmation) !== PROJECTION_CONFIRMATION) {
    throw new Error("confirmation does not authorize Shopify projection configuration");
  }

  const jobs = await listJobs(ctx);
  const bound = [];
  for (const target of plan.projections) {
    const label = `Shopify projection ${target.projection}`;
    const job = uniqueNamedRow(jobs, target.job_name, `${label} job`);
    const jobId = configurationId(job, `${label} job`);
    const subscriptions = await projectionSubscriptions(ctx, jobId);
    // Bind each expected rule to its own ID before any updates can mutate the listed rows.
    const remaining = new Set(target.matches.map((match) => JSON.stringify(match)));
    const matches = new Map<string, string>();
    for (const row of subscriptions) {
      const id = configurationId(row, `${label} subscription`);
      if (
        matches.has(id) ||
        row.job_definition_id !== jobId ||
        row.event_type !== "record.ingested" ||
        typeof row.match_json !== "string" ||
        !remaining.has(row.match_json)
      ) {
        throw new Error(`${label} subscription contract drifted`);
      }
      requireEnabledFlag(row, `${label} subscription`);
      matches.set(id, row.match_json);
      remaining.delete(row.match_json);
    }
    if (remaining.size) {
      throw new Error(`${label} subscription contract drifted`);
    }
    bound.push({ target, jobId, matches });
  }

  const disable = bound.flatMap(({ jobId, matches }) => [
    ...Array.from(matches.keys(), (id) => async () =>
      unwrapPayload(await ctx.nex.events.subscriptions.update({ id, enabled: false })),
    ),
    async () => unwrapPayload(await ctx.nex.jobs.update({ id: jobId, status: "inactive" })),
  ]);
  try {
    for (const action of disable) await action();
    for (const { target, jobId, matches } of bound) {
      if (!target.enabled) continue;
      unwrapPayload(await ctx.nex.jobs.update({ id: jobId, status: "active" }));
      for (const id of matches.keys()) {
        unwrapPayload(await ctx.nex.events.subscriptions.update({ id, enabled: true }));
      }
    }

    const jobRows = await listJobs(ctx);
    for (const { target, jobId, matches } of bound) {
      const label = `Shopify projection ${target.projection}`;
      const job = uniqueNamedRow(jobRows, target.job_name, `${label} job`);
      if (job.id !== jobId || job.status !== (target.enabled ? "active" : "inactive")) {
        throw new Error(`${label} job failed exact readback`);
      }
      const subscriptions = await projectionSubscriptions(ctx, jobId);
      const byId = new Map(subscriptions.map((row) => [row.id, row]));
      if (subscriptions.length !== matches.size) {
        throw new Error(`${label} subscriptions failed exact readback`);
      }
      for (const [id, match] of matches) {
        const row = byId.get(id);
        if (
          !row ||
          row.job_definition_id !== jobId ||
          row.event_type !== "record.ingested" ||
          row.match_json !== match ||
          parseEnabledFlag(row.enabled) !== target.enabled
        ) {
          throw new Error(`${label} subscriptions failed exact readback`);
        }
      }
    }
  } catch (error) {
    return rollback(disable, "projection", error);
  }
  return { state: "applied", ...plan };
};

export const projectShopifyCustomerCohort: NexAppMethodHandler = async (ctx) => {
  const recordIds = requireCohortRecordIds(ctx.params);

  // Validate the entire requested cohort before the first identity observation.
  // The observation itself is replay-safe, so a retry after a downstream failure
  // cannot create a second entity, contact, or observation for the same record.
  const loaded = unwrapPayload(await ctx.nex.records.get_many({ ids: recordIds }));
  const records = validateShopifyRecordBatch(recordIds, loaded.records, "Shopify customer cohort");
  for (const { record } of records) {
    buildShopifyCustomerObservation(record, { allowLegacyText: true });
  }

  const identityClient = ctx.nex as unknown as Parameters<
    typeof projectShopifyCustomerIdentities
  >[0];
  const projected = await projectShopifyCustomerIdentities(
    identityClient,
    records.map(({ record }) => record),
    { allowLegacyText: true },
  );
  const results: RuntimeRow[] = projected.map((result, index) => ({
    ...result,
    record_id: records[index]!.recordId,
  }));

  return {
    state: "succeeded",
    records_requested: recordIds.length,
    records_projected: results.length,
    created_entities: results.filter((row) => row.created_entity === true).length,
    created_contacts: results.filter((row) => row.created_contact === true).length,
    replayed: results.filter((row) => row.replayed === true).length,
    results,
    provider_write_authority: false,
  };
};

export default {
  "moonsleep-commerce.healthcheck": healthcheck,
  "moonsleep-commerce.shopify-source.seed-identities": seedShopifySourceIdentities,
  "moonsleep-commerce.shopify-source.trigger": triggerShopifySource,
  "moonsleep-commerce.shopify-source.configure-schedules": configureShopifySourceSchedules,
  "moonsleep-commerce.shopify-projections.configure": configureShopifyProjections,
  "moonsleep-commerce.shopify-customers.project-cohort": projectShopifyCustomerCohort,
};
