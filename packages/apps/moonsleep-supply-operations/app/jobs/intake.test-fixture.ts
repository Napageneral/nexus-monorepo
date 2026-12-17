import { vi } from "vitest";
import type { JobScriptContext } from "./runtime.js";
import {
  INTERNAL_MOONSLEEP_SUPPLY_INTAKE_JOB_ID,
  INTERNAL_MOONSLEEP_SUPPLY_SITUATION_JOB_ID,
} from "./moonsleep-supply-inputs-contract.js";
export const recordId = `record_${"a".repeat(64)}`;

export function gmailRecord(params: {
  from: string;
  to: string;
  subject: string;
  content: string;
  direction?: "inbound" | "outbound";
  headers?: Record<string, string>;
  id?: string;
  recipients?: string[];
  labelIds?: string[];
}) {
  const direction = params.direction ?? "inbound";
  return {
    id: params.id ?? recordId,
    platform: "gmail",
    source_record_type: "gmail.message",
    content: params.content,
    connection_id: "gmail-connection-1",
    thread_id: "thread-gap-1",
    sender_entity_id: params.from,
    sender_contact_id: params.from,
    receiver_contact_id: params.to,
    recipients: params.recipients ?? [params.to],
    timestamp: 1_758_100_000_000,
    received_at: 1_758_100_000_100,
    metadata: {
      direction,
      thread_id: "thread-gap-1",
      ...(params.labelIds ? { label_ids: params.labelIds } : {}),
      subject: params.subject,
      immutable_record_payload_sha256: "c".repeat(64),
      headers: { message_id: "<m1@greatampack.com>", ...params.headers },
    },
  };
}

/**
 * The live capture's shape, as records.get returned it on fatman 2026-09-17 for the Surewal
 * group thread: direction is "incoming" on every message, our account 2216843498932 is the
 * sender when Tyler writes, names live in metadata.adapter_contacts, payload.metadata is null.
 */
export function alibabaRecord(speaker: "rebecca" | "tyler", content: string) {
  const sender = speaker === "rebecca" ? "2215891521413" : "2216843498932";
  return {
    id: recordId,
    platform: "alibaba",
    source_record_type: "alibaba.message",
    content,
    connection_id: "moonsleep-alibaba",
    container_id: "$2$41442601924$PNM@icbu",
    thread_id: "$2$41442601924$PNM@icbu",
    space_id: "moonsleep-alibaba",
    sender_contact_id: sender,
    sender_entity_id: sender,
    sender_name: null,
    receiver_contact_id: "moonsleep-alibaba",
    timestamp: 1_758_100_000_000,
    received_at: 1_758_100_000_100,
    metadata: {
      company_name: null,
      direction: "incoming",
      identity_contract: "alibaba.identity-directory.v2",
      message_receiver_id: "moonsleep-alibaba",
      message_receiver_name: "MoonSleep Alibaba",
      provider_account_ref: "moonsleep-alibaba",
      source_system: "alibaba_messenger",
      supplier_account_id: "$2$41442601924$PNM@icbu",
      supplier_ali_id: sender,
      immutable_record_payload_sha256: "d".repeat(64),
      adapter_contacts: [
        { sender_id: "$2$41442601924$PNM@icbu", sender_name: "MoonSleep Project -Surewal" },
        { sender_id: "2215891521413" },
        { sender_id: "2216843498932" },
      ],
    },
    payload: {
      metadata: null,
      recipients: [{ id: "moonsleep-alibaba", name: null }],
      source_metadata: {
        sender: { id: sender, name: speaker === "rebecca" ? "Rebecca Liu" : "Tyler" },
      },
    },
  };
}

/** Loop bookkeeping answers for an intake fake: one open loop, one state facet, all idempotent. */
function loopRuntimeAnswers(
  state: {
    loops: Map<string, number>;
    attachments: Map<string, Record<string, unknown>>;
    facetIds: string[];
    loopCreates: Record<string, unknown>[];
  },
  method: string,
  params: Record<string, unknown>,
): unknown {
  switch (method) {
    case "graph.configurations.register":
      return { basis: { basis_type: "governed_configuration" }, replayed: false };
    case "facets.definitions.get":
      state.facetIds.push(String(params.id));
      return { definition: { id: params.id, definition_version: 1 } };
    case "loops.get": {
      const revision = state.loops.get(String(params.id));
      if (revision === undefined) {
        throw new Error("object_not_found");
      }
      return { loop: { id: params.id, revision, lifecycle_state: "open" } };
    }
    case "loops.create":
      state.loops.set(String(params.id), 1);
      state.loopCreates.push(params);
      return { loop: { id: params.id, revision: 1 }, replayed: false };
    case "graph.relationships.assert":
      return { relationship: { id: "rel" }, replayed: false };
    case "memory.evidence.foundation.create":
      return {
        episode: { episode_id: "episode-1" },
        facts: [{ item: { fact: { id: "fact_test" } }, reused: false }],
        sets: [{ set: { id: "evidence_set_test" }, reused: false }],
        reused: false,
      };
    case "memory.evidence.observations.head.get":
      return { item: null };
    case "memory.evidence.observations.commit":
      return {
        item: {
          observation: { id: "observation_test" },
          receipt: { receipt_id: "evidence_commit_receipt_test", new_head_id: "observation_test" },
        },
        reused: false,
      };
    case "facets.attachments.get": {
      const row = state.attachments.get(String(params.id).replace(/:state$/u, ""));
      if (!row) {
        throw new Error("object_not_found: Facet Attachment not found");
      }
      return { attachment: row };
    }
    case "facets.attachments.create": {
      const row = {
        ...params,
        id: params.id,
        revision: 1,
        values: params.values,
        lifecycle_state: "active",
      };
      const key = String(params.attachment_slot === "cursor" ? params.id : params.subject_id);
      if (state.attachments.has(key)) throw new Error("already_exists");
      state.attachments.set(key, row);
      return { attachment: row, replayed: false };
    }
    case "facets.attachments.revise": {
      const row = state.attachments.get(String(params.subject_id)) ?? {};
      const revised = { ...row, revision: Number(row.revision ?? 1) + 1, values: params.values };
      state.attachments.set(String(params.subject_id), revised);
      return { attachment: revised, replayed: false };
    }
    default:
      return undefined;
  }
}

export function intakeContext(
  record: Record<string, unknown>,
  platform: "gmail" | "alibaba",
  config: Record<string, unknown> = {},
  options: {
    threadRecords?: Record<string, unknown>[];
    /** What records.list answers for one instant read whole (after_timestamp + a before cursor). */
    instantRecords?: Record<string, unknown>[];
    loopFailure?: boolean;
    /** What inspect focus=inputs answers when the Situation seals the inputs' health. */
    inputsAnswer?: Record<string, unknown>;
  } = {},
) {
  const loopState = {
    loops: new Map<string, number>(),
    attachments: new Map<string, Record<string, unknown>>(),
    facetIds: [] as string[],
    loopCreates: [] as Record<string, unknown>[],
  };
  const invoke = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (options.loopFailure && method === "graph.configurations.register") {
      throw new Error("graph unavailable");
    }
    const loopAnswer = loopRuntimeAnswers(loopState, method, params);
    if (loopAnswer !== undefined) {
      return loopAnswer;
    }
    if (method === "records.get" && params.id === record.id) {
      return { record };
    }
    if (method === "contacts.observe") {
      return { canonical_entity_id: `entity_observed_${String(params.platform)}`, replayed: false };
    }
    if (method === "jobs.runs.list") {
      return { runs: [] };
    }
    if (method === "jobs.invoke") {
      return { run: { id: "jobrun-supply-situation-1" }, replayed: false };
    }
    if (method === "moonsleep.supply_operations.inspect" && params.focus === "inputs") {
      return (
        options.inputsAnswer ?? { focus: "inputs", status: "ok", inputs_stalled: [], note: "" }
      );
    }
    if (method === "records.list") {
      if (params.after_timestamp !== undefined) {
        return { records: options.instantRecords ?? [] };
      }
      return { records: [record, ...(options.threadRecords ?? [])] };
    }
    throw new Error(`unexpected method ${method}`);
  });
  const ctx: JobScriptContext = {
    job: {
      id: INTERNAL_MOONSLEEP_SUPPLY_INTAKE_JOB_ID,
      name: "supply-intake",
      description: null,
      config: {
        situation_job_id: INTERNAL_MOONSLEEP_SUPPLY_SITUATION_JOB_ID,
        agent_entity_id: "entity_observed_supply_agent",
        loop_actor_entity_id: "entity_observed_supply_agent",
        alibaba_suppliers: { "$2$41442601924$PNM@icbu": "surewal" },
        ...config,
      },
    },
    run: {
      id: "jobrun-supply-intake-1",
      trigger_source: "event",
      created_at: new Date(0).toISOString(),
    },
    abortSignal: new AbortController().signal,
    input: {
      event: {
        id: "event-1",
        type: "record.ingested",
        properties: { platform, record_id: String(record.id) },
      },
    },
    invoke: invoke as JobScriptContext["invoke"],
    log: { info: vi.fn(), warn: vi.fn() },
    now: new Date("2026-09-17T18:00:00.000Z"),
  };
  return { ctx, loopState, invoke };
}
