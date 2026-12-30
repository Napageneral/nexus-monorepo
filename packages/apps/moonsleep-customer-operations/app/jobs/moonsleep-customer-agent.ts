import { asObject, jobLimit } from "./operations-values.js";
import { sessions, type SessionAccess, type PreparedWorkspace } from "./runtime.js";
import type { JobScriptContext } from "./runtime.js";
import { runMoonSleepMainSessionTurn } from "./moonsleep-customer-investigation.js";
import {
  MOONSLEEP_COUNTERPARTY_CLASSES,
  MOONSLEEP_TRIAGE_VALUES,
  normalizeMoonSleepTriage,
} from "./moonsleep-customer-loops-contract.js";

/**
 * The dedicated Customer Operations agent (Tyler 2026-09-23: "I just want a dedicated adhoc agent like I
 * already have, but it gets messages sent to it by the ingested subscribed sources"). One Claude Code
 * session on Opus 5.5 a day, set up like Tyler's ad-hoc agent: its role's instructions are its CLAUDE.md,
 * and its working state is files in its workspace (queue.md, one file per case, the casebook of his
 * replies), so a fresh session loses nothing. A turn is a roundup pass, a batch of events or Tyler's words;
 * the agent writes every case it changed to outbox/<run id>.json, and each becomes a draft record the
 * Customer Service page reads. No effect: it drafts and proposes, it never sends or changes anything.
 * It replaces the Codex investigation, whose one shared conversation read about 190,000 tokens per
 * decision (2026-09-23).
 */
export {
  INTERNAL_MOONSLEEP_CUSTOMER_AGENT_DRAFT_SCRIPT_PATH,
  INTERNAL_MOONSLEEP_CUSTOMER_AGENT_EVENTS_SCRIPT_PATH,
  INTERNAL_MOONSLEEP_CUSTOMER_AGENT_TURN_SCRIPT_PATH,
  MOONSLEEP_CUSTOMER_AGENT_DRAFT_JOB_NAME,
  MOONSLEEP_CUSTOMER_AGENT_EVENTS_JOB_NAME,
  MOONSLEEP_CUSTOMER_AGENT_TURN_JOB_NAME,
} from "./moonsleep-customer-agent-contract.js";
export const MOONSLEEP_CUSTOMER_AGENT_SESSION_PREFIX =
  "session:moonsleep-customer-operations:claude";
export const MOONSLEEP_CUSTOMER_AGENT_MODEL = "claude-cli/claude-opus-5-5";
export const MOONSLEEP_CUSTOMER_AGENT_WORKFLOW = "moonsleep_customer_agent_v1";
const SESSION_ORIGIN = "moonsleep_customer_operations";
/** A roundup over forty cases reads each one through the inspect tool; it gets most of the job's hour. */
const DEFAULT_REPLY_WAIT_MS = 50 * 60_000;
const MAX_EVENTS = 200;
const MAX_CASES = 120;
const MAX_ENTRIES = 200;
const MAX_TEXT = 4_000;
const APPROVAL_KINDS = new Set(["semantic", "operational", "customer_send"]);

type Store = Pick<SessionAccess, "listAgentSessions" | "upsertAgentSession" | "getBoundResume">;

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function clip(value: string, max = MAX_TEXT): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function stringList(value: unknown, max = 40): string[] {
  const list = Array.isArray(value)
    ? value
    : typeof value === "string" && value.trim()
      ? [value]
      : [];
  return list
    .map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry)))
    .map((entry) => entry.trim())
    .filter(Boolean)
    .slice(0, max)
    .map((entry) => clip(entry, 1_000));
}

function nonRetryable(message: string): Error {
  return Object.assign(new Error(message), { retryable: false });
}

/** The agent's day in Central time: the session rolls at midnight there, before Tyler's morning. */
export function moonSleepCustomerAgentDay(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export function moonSleepCustomerAgentSessionId(now: Date): string {
  return `${MOONSLEEP_CUSTOMER_AGENT_SESSION_PREFIX}:${moonSleepCustomerAgentDay(now)}`;
}

/** Today's session, bound to the agent's role, model and workspace; created on the day's first turn. */
export async function ensureMoonSleepCustomerAgentDaySession(params: {
  store: Pick<Store, "listAgentSessions" | "upsertAgentSession">;
  agentEntityId: string;
  workspaceId: string;
  roleConfigId: string;
  modelConfigId: string;
  now: Date;
}): Promise<string> {
  const id = moonSleepCustomerAgentSessionId(params.now);
  const nowMs = params.now.getTime();
  const sessions = await params.store.listAgentSessions({
    workspace_id: params.workspaceId,
    entity_id: params.agentEntityId,
    limit: 1000,
  });
  const existing = sessions.find((session) => session.id === id && session.status !== "deleted");
  if (existing) {
    if (
      existing.role_config_id !== params.roleConfigId ||
      existing.model_config_id !== params.modelConfigId
    ) {
      await params.store.upsertAgentSession({
        ...existing,
        role_config_id: params.roleConfigId,
        model_config_id: params.modelConfigId,
        updated_at: nowMs,
      });
    }
    return id;
  }
  await params.store.upsertAgentSession({
    id,
    conversation_id: null,
    entity_id: params.agentEntityId,
    workspace_id: params.workspaceId,
    role_config_id: params.roleConfigId,
    model_config_id: params.modelConfigId,
    parent_session_id: null,
    created_at: nowMs,
    updated_at: nowMs,
    status: "active",
    origin: SESSION_ORIGIN,
    origin_session_id: null,
  });
  return id;
}
/** One case of a roundup pass, as the page lists it: the message to answer and who sent it. */
export type MoonSleepAgentQueueCase = {
  logical_message_id: string;
  communication_stream_id?: string;
  loop_id?: string;
  customer_entity_id?: string;
  customer?: string;
  subject?: string;
  orders?: string[];
  received_at?: string;
  note?: string;
};

export type MoonSleepAgentTurnInput = {
  mode: "roundup" | "events" | "message";
  events: string[];
  cases: MoonSleepAgentQueueCase[];
  message: string;
  from: string;
};

export function parseMoonSleepAgentTurnInput(value: unknown): MoonSleepAgentTurnInput {
  const input = asObject(value);
  const mode = asString(input.mode);
  if (mode !== "roundup" && mode !== "events" && mode !== "message") {
    throw nonRetryable("customer agent turn requires mode roundup, events or message");
  }
  const cases = (Array.isArray(input.cases) ? input.cases : [])
    .map((entry) => asObject(entry))
    .filter((entry) => asString(entry.logical_message_id))
    .slice(0, MAX_CASES)
    .map((entry) => ({
      logical_message_id: asString(entry.logical_message_id),
      ...(asString(entry.communication_stream_id)
        ? { communication_stream_id: asString(entry.communication_stream_id) }
        : {}),
      ...(asString(entry.loop_id) ? { loop_id: asString(entry.loop_id) } : {}),
      ...(asString(entry.customer_entity_id)
        ? { customer_entity_id: asString(entry.customer_entity_id) }
        : {}),
      ...(asString(entry.customer) ? { customer: clip(asString(entry.customer), 200) } : {}),
      ...(asString(entry.subject) ? { subject: clip(asString(entry.subject), 200) } : {}),
      ...(Array.isArray(entry.orders) ? { orders: stringList(entry.orders, 10) } : {}),
      ...(asString(entry.received_at) ? { received_at: asString(entry.received_at) } : {}),
      ...(asString(entry.note) ? { note: clip(asString(entry.note), 300) } : {}),
    }));
  const parsed: MoonSleepAgentTurnInput = {
    mode,
    events: stringList(input.events, MAX_EVENTS),
    cases,
    message: clip(asString(input.message).trim(), 8_000),
    from: clip(asString(input.from).trim(), 200),
  };
  if (mode === "events" && parsed.events.length === 0) {
    throw nonRetryable("customer agent events turn carries no events");
  }
  if (mode === "message" && !parsed.message) {
    throw nonRetryable("customer agent message turn carries no message");
  }
  return parsed;
}

const OUTBOX_CONTRACT = [
  "The outbox file is a JSON array, one entry per case you changed this turn:",
  '{"logical_message_id": the message you answer, "communication_stream_id", "loop_id", "customer_entity_id" (as given),',
  ' "triage", "counterparty_class", "customer_need": one line, "draft": the full reply or null, "no_reply_reason": why when null,',
  ` "triage" is one of: ${MOONSLEEP_TRIAGE_VALUES.join(", ")} (the page groups cases by it),`,
  ` "counterparty_class" is one of: ${MOONSLEEP_COUNTERPARTY_CLASSES.join(", ")},`,
  ' "proposed_operations": one short sentence each ("Cancel #21533 and refund $231.66."),',
  ' "approval_items": [{"vector": "semantic" (Tyler\'s call) | "operational" | "customer_send", "summary"}],',
  ' "current_truth": the facts you checked, with their sources, "unknown_or_contradictory": what you could not settle,',
  ' "order_refs": ["#21533"], "commitments": [{"statement", "category", "due_condition"}]}.',
  "Write it last, after the case files and queue.md. An empty array when no case changed.",
].join("\n");

export function buildMoonSleepCustomerAgentPrompt(
  input: MoonSleepAgentTurnInput,
  runId: string,
  outboxPath: string,
  day: string,
): string {
  const lines = [`Run ${runId}. MoonSleep Customer Operations, ${day}.`];
  if (input.mode === "roundup") {
    lines.push(
      `Roundup pass. Read queue.md first, then work every open case on Tyler's tab below (${input.cases.length}).`,
      "For each: open or create cases/<logical_message_id>.md, read what you need with the inspect tool (thread, order, storefront, policy), check the casebook for the closest case, and write or refresh the draft and the proposed actions. Update queue.md as you go.",
      ...input.cases.map((entry) =>
        [
          `- ${entry.logical_message_id}`,
          entry.customer ? `from ${entry.customer}` : "",
          entry.subject ? `"${entry.subject}"` : "",
          entry.orders?.length ? entry.orders.join(" ") : "",
          entry.received_at ? `at ${entry.received_at}` : "",
          entry.communication_stream_id ? `stream ${entry.communication_stream_id}` : "",
          entry.loop_id ? `loop ${entry.loop_id}` : "",
          entry.customer_entity_id ? `customer ${entry.customer_entity_id}` : "",
          entry.note ? `(${entry.note})` : "",
        ]
          .filter(Boolean)
          .join(" "),
      ),
    );
  } else if (input.mode === "events") {
    lines.push(
      `${input.events.length} new events since your last turn:`,
      ...input.events.map((event) => `- ${event}`),
      "Work each one per your instructions: the case file, the facts it changes, the draft, queue.md.",
    );
  } else {
    lines.push(
      `Tyler${input.from ? ` (${input.from})` : ""} says:`,
      input.message,
      "Answer him first, in a few short sentences. If his words are a ruling, write it to your memory and to proposals/store-rows.md. If they change a case, redo that case.",
    );
  }
  lines.push(`When you are done, write ${outboxPath}.`, OUTBOX_CONTRACT);
  return lines.join("\n");
}

/** One case the agent changed, as it wrote it to the outbox, shaped as the investigation's envelope. */
export type MoonSleepAgentOutboxEntry = {
  logical_message_id: string;
  communication_stream_id: string | null;
  loop_id: string | null;
  customer_entity_id: string | null;
  envelope: Record<string, unknown>;
};

const COUNTERPARTY_CLASS_SET: ReadonlySet<string> = new Set(MOONSLEEP_COUNTERPARTY_CLASSES);
const OTHER_TRIAGE_BY_CLASS: Record<string, string> = {
  customer: "other_customer",
  partner: "other_partner",
  carrier: "other_carrier",
  supplier: "other_supplier",
};

/**
 * The page groups a case by its triage and hides the nothing-owed ones (2026-09-23: the first roundup's own
 * words, "needs_reply" and "partner_no_action", put every draft under Other). Exact values pass; a known
 * paraphrase maps; anything else becomes the other_* of its class, never a nothing-owed value that would
 * hide a draft. The agent's own words are kept beside them.
 */
export function agentTriageOf(
  triageValue: unknown,
  classValue: unknown,
): { triage: string; counterpartyClass: string; raw: Record<string, string> } {
  const classRaw = asString(classValue).trim().toLowerCase();
  const counterpartyClass = COUNTERPARTY_CLASS_SET.has(classRaw)
    ? classRaw
    : classRaw
      ? "unknown"
      : "customer";
  const normalized = normalizeMoonSleepTriage(triageValue);
  const triage =
    normalized.exact || normalized.triage !== "other_unclassified"
      ? normalized.triage
      : (OTHER_TRIAGE_BY_CLASS[counterpartyClass] ?? "other_unclassified");
  const raw: Record<string, string> = {};
  if (!normalized.exact && normalized.raw) {
    raw.triage_raw = clip(normalized.raw, 80);
  }
  if (classRaw && counterpartyClass !== classRaw) {
    raw.counterparty_class_raw = clip(classRaw, 40);
  }
  return { triage, counterpartyClass, raw };
}

export function parseMoonSleepAgentOutbox(text: string): {
  entries: MoonSleepAgentOutboxEntry[];
  errors: string[];
} {
  const errors: string[] = [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return {
      entries: [],
      errors: [`outbox is not JSON: ${error instanceof Error ? error.message : String(error)}`],
    };
  }
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(asObject(raw).cases)
      ? (asObject(raw).cases as unknown[])
      : null;
  if (!list) {
    return { entries: [], errors: ["outbox is not a JSON array of cases"] };
  }
  const entries: MoonSleepAgentOutboxEntry[] = [];
  for (const [index, value] of list.slice(0, MAX_ENTRIES).entries()) {
    const entry = asObject(value);
    const logicalMessageId = asString(entry.logical_message_id).trim();
    if (!logicalMessageId) {
      errors.push(`entry ${index} names no logical_message_id`);
      continue;
    }
    const draftValue = entry.draft;
    const draft = typeof draftValue === "string" && draftValue.trim() ? draftValue.trim() : null;
    const approvalItems = (Array.isArray(entry.approval_items) ? entry.approval_items : [])
      .map((item) => asObject(item))
      .filter((item) => asString(item.summary))
      .slice(0, 20)
      .map((item) => ({
        vector: APPROVAL_KINDS.has(asString(item.vector ?? item.kind))
          ? asString(item.vector ?? item.kind)
          : "operational",
        summary: clip(asString(item.summary), 1_000),
      }));
    const commitments = (Array.isArray(entry.commitments) ? entry.commitments : [])
      .map((item) => asObject(item))
      .filter((item) => asString(item.statement))
      .slice(0, 10)
      .map((item) => ({
        statement: clip(asString(item.statement), 500),
        category: clip(asString(item.category), 80),
        ...(asString(item.due_at) ? { due_at: asString(item.due_at) } : {}),
        ...(asString(item.due_condition)
          ? { due_condition: clip(asString(item.due_condition), 300) }
          : {}),
      }));
    const unknown = stringList(entry.unknown_or_contradictory);
    const noReply = clip(asString(entry.no_reply_reason).trim(), 1_000);
    const { triage, counterpartyClass, raw } = agentTriageOf(
      entry.triage,
      entry.counterparty_class,
    );
    entries.push({
      logical_message_id: logicalMessageId,
      communication_stream_id: asString(entry.communication_stream_id) || null,
      loop_id: asString(entry.loop_id) || null,
      customer_entity_id: asString(entry.customer_entity_id) || null,
      envelope: {
        triage,
        counterparty_class: counterpartyClass,
        ...raw,
        customer_need: clip(asString(entry.customer_need), 600),
        current_truth: stringList(entry.current_truth),
        unknown_or_contradictory: draft || !noReply ? unknown : [noReply, ...unknown].slice(0, 40),
        order_refs: stringList(entry.order_refs, 20),
        proposed_response: { send: false, draft: draft ? clip(draft, 8_000) : null },
        proposed_operations: stringList(entry.proposed_operations, 20),
        approval_items: approvalItems,
        commitments,
        follow_up: clip(asString(entry.follow_up), 1_000),
        coverage: { logical_message_ids: [logicalMessageId] },
        evidence_references: stringList(entry.evidence_references, 60),
      },
    });
  }
  return { entries, errors };
}

/**
 * The customer-service policy the agent carries into every turn, the way Tyler's own agent starts each
 * session with the full policy read: copied from the latest published policy store into the session's
 * `policy/` folder, where the role's CLAUDE.md imports each file. 2026-09-23: on its first roundup the
 * agent read policy.md in three slices and never voice.md or the reply bank, then worked from a digest
 * of its own that went stale.
 */
export const MOONSLEEP_AGENT_POLICY_FILES = [
  "docs/START-HERE.md",
  "docs/systems/customer-service/policy.md",
  "docs/systems/customer-service/invariants.md",
  "docs/systems/customer-service/operations.md",
  "docs/systems/customer-service/capabilities.md",
  "docs/systems/customer-service/language.md",
  "docs/customer-comms/voice.md",
  "docs/customer-comms/reply-bank.md",
  "docs/fulfillment-invariants.md",
  "docs/seams/customer-service--fulfillment.md",
  "docs/systems/partners/policy.md",
] as const;

/**
 * When the agent reads its policy into the conversation, the way Tyler's own agent does: in full at the
 * start of each day's conversation and after the conversation compacts (the summary drops the text), the
 * changed files when the store moves, and otherwise not at all (Tyler 2026-09-24: "what if the policies
 * are only loaded when things change or if I notice that it is drifting"). Tyler's own words can always
 * ask for a re-read.
 */
export function moonSleepAgentPolicyRead(params: {
  newConversation: boolean;
  compactions: number;
  lastRead: { commit?: string; compactions?: number } | null;
  commit: string | null;
  changedFiles: string[];
}): { files: string[]; reason: string } | null {
  const all = MOONSLEEP_AGENT_POLICY_FILES.map((file) => `policy/${file}`);
  if (params.newConversation || !params.lastRead) {
    return { files: all, reason: "this is the start of today's conversation" };
  }
  if (params.compactions > (params.lastRead.compactions ?? 0)) {
    return { files: all, reason: "the conversation was compacted since your last read" };
  }
  if (params.commit && params.commit !== params.lastRead.commit && params.changedFiles.length > 0) {
    return {
      files: params.changedFiles.map((file) => `policy/${file}`),
      reason: `the policy store changed (commit ${params.commit.slice(0, 9)})`,
    };
  }
  return null;
}

type AgentTurnConfig = {
  agent_entity_id: string;
  workspace_id: string;
  workspace_dir: string;
  role_config_id: string;
  model_config_id: string;
  draft_job_id: string;
  reply_wait_ms: number;
};

function parseAgentTurnConfig(value: Record<string, unknown>): AgentTurnConfig {
  const config = {
    agent_entity_id: asString(value.agent_entity_id),
    workspace_id: asString(value.workspace_id),
    workspace_dir: asString(value.workspace_dir),
    role_config_id: asString(value.role_config_id),
    model_config_id: asString(value.model_config_id),
    draft_job_id: asString(value.draft_job_id),
    reply_wait_ms: jobLimit(value, "reply_wait_ms") ?? DEFAULT_REPLY_WAIT_MS,
  };
  for (const [key, entry] of Object.entries(config)) {
    if (entry === "") {
      throw nonRetryable(`customer agent turn requires ${key} in job configuration`);
    }
  }
  return config;
}

export type MoonSleepCustomerAgentTurnDeps = {
  store?: Store;
  runTurn?: typeof runMoonSleepMainSessionTurn;
};
export async function executeMoonSleepCustomerAgentTurn(
  ctx: JobScriptContext,
  deps: MoonSleepCustomerAgentTurnDeps = {},
): Promise<Record<string, unknown>> {
  const input = parseMoonSleepAgentTurnInput(ctx.input);
  const config = parseAgentTurnConfig(asObject(ctx.job.config));
  const workspace = await ctx.invoke<{ ready: boolean }>("agents.sessions.workspace.check", {
    workspace_id: config.workspace_id,
  });
  if (workspace.ready !== true) throw nonRetryable("agent workspace is missing on this host");
  const store = deps.store ?? sessions(ctx.invoke);
  const sessionId = await ensureMoonSleepCustomerAgentDaySession({
    store,
    agentEntityId: config.agent_entity_id,
    workspaceId: config.workspace_id,
    roleConfigId: config.role_config_id,
    modelConfigId: config.model_config_id,
    now: ctx.now,
  });

  // The host owns the sandbox, links, policy checkout and compaction markers.
  const {
    sessionDir, links, policy, compactions: workspaceCompactions, lastRead,
  } = await ctx.invoke<PreparedWorkspace>("agents.sessions.workspace.prepare", {
    session_id: sessionId,
    workspace_id: config.workspace_id,
    policy_files: MOONSLEEP_AGENT_POLICY_FILES,
  });
  // Nex's copy of the policy store is retired (2026-11-30): with no current commit the turn stops here rather
  // than run on whatever copy this session folder still holds. The agent runs again only once it reads the
  // rules from moonsleep-v1 main.
  if (!policy.commit) {
    throw nonRetryable(
      `customer agent turn has no current policy, so it does not run on the copy in its session folder: ${policy.error ?? "no policy store"}`,
    );
  }
  const resume = await store.getBoundResume(sessionId);
  const compactions = Math.max(resume.compactions, workspaceCompactions);
  const policyRead = moonSleepAgentPolicyRead({
    newConversation: resume.cli_resume_id === null,
    compactions,
    lastRead,
    commit: policy.commit,
    changedFiles: policy.changedFiles ?? [],
  });
  const outboxRelative = `outbox/${ctx.run.id}.json`;
  const prompt = [
    ...(policyRead
      ? [
          `Before anything else, read your policy in full, because ${policyRead.reason}:`,
          ...policyRead.files.map((file) => `- ${file}`),
          "",
        ]
      : []),
    buildMoonSleepCustomerAgentPrompt(
      input,
      ctx.run.id,
      outboxRelative,
      moonSleepCustomerAgentDay(ctx.now),
    ),
  ].join("\n");
  if (policyRead) {
    await ctx
      .invoke("agents.sessions.workspace.read_marker", {
        session_id: sessionId,
        commit: policy.commit,
        compactions,
        at: ctx.now.toISOString(),
      })
      .catch(() => undefined);
  }
  const turn = await (deps.runTurn ?? runMoonSleepMainSessionTurn)(ctx, {
    sessionId,
    prompt,
    workflow: MOONSLEEP_CUSTOMER_AGENT_WORKFLOW,
    runContext: { no_effect: true, mode: input.mode },
    replyWaitMs: config.reply_wait_ms,
  });

  let outboxText = "";
  let outboxError: string | null = null;
  try {
    const result = await ctx.invoke<{ text: string }>("agents.sessions.workspace.outbox", {
      session_id: sessionId,
      run_id: ctx.run.id,
    });
    outboxText = result.text;
  } catch (error) {
    outboxError =
      "no outbox at " +
      outboxRelative +
      ": " +
      (error instanceof Error ? error.message : String(error));
  }
  const outbox = outboxText ? parseMoonSleepAgentOutbox(outboxText) : { entries: [], errors: [] };
  const turnId = asString(asObject(turn.reply).turnId) || null;
  const drafts: Record<string, unknown>[] = [];
  const errors = [...(outboxError ? [outboxError] : []), ...outbox.errors];
  for (const entry of outbox.entries) {
    try {
      const invoked = asObject(
        await ctx.invoke("jobs.invoke", {
          job_id: config.draft_job_id,
          trigger_source: "moonsleep_customer_agent_turn",
          input: {
            logical_message_id: entry.logical_message_id,
            situation: {
              logical_message_id: entry.logical_message_id,
              communication_stream_id: entry.communication_stream_id,
              loop_id: entry.loop_id,
              customer_entity_id: entry.customer_entity_id,
            },
            envelope: entry.envelope,
            source_run_id: ctx.run.id,
            session_id: turn.sessionId,
            turn_id: turnId,
            model: MOONSLEEP_CUSTOMER_AGENT_MODEL,
          },
          max_attempts: 2,
          idempotency_key: `moonsleep:customer-agent-draft:${ctx.run.id}:${entry.logical_message_id}`,
        }),
      );
      drafts.push({
        logical_message_id: entry.logical_message_id,
        draft_run_id: asString(asObject(invoked.run).id) || null,
        has_draft: Boolean(asObject(entry.envelope.proposed_response).draft),
      });
    } catch (error) {
      errors.push(
        `${entry.logical_message_id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return {
    ok: true,
    no_effect: true,
    mode: input.mode,
    session_id: turn.sessionId,
    turn_id: turnId,
    model: MOONSLEEP_CUSTOMER_AGENT_MODEL,
    session_dir: sessionDir,
    working_files: links,
    policy,
    policy_read: policyRead,
    continues_conversation: resume.cli_resume_id !== null,
    cases_given: input.cases.length,
    events_given: input.events.length,
    outbox: outboxRelative,
    outbox_entries: outbox.entries.length,
    drafts,
    reply: clip(asString(asObject(turn.reply).text), 4_000),
    errors: errors.slice(0, 50),
  };
}

/**
 * One case's draft as the agent wrote it, recorded in the investigation's output shape (proposal.envelope,
 * the Situation's ids) so the Customer Service page reads it unchanged. No effect.
 */
export async function executeMoonSleepCustomerAgentDraft(
  ctx: JobScriptContext,
): Promise<Record<string, unknown>> {
  const input = asObject(ctx.input);
  const logicalMessageId = asString(input.logical_message_id);
  const envelope = asObject(input.envelope);
  if (!logicalMessageId || Object.keys(envelope).length === 0) {
    throw nonRetryable("customer agent draft requires logical_message_id and envelope");
  }
  return {
    ok: true,
    no_effect: true,
    logical_message_id: logicalMessageId,
    proposal: { status: "proposed", envelope },
    evidence_cutoff: ctx.now.toISOString(),
    model: asString(input.model) || MOONSLEEP_CUSTOMER_AGENT_MODEL,
    source_run_id: asString(input.source_run_id) || null,
    session_id: asString(input.session_id) || null,
    turn_id: asString(input.turn_id) || null,
  };
}

/** The refresh roundups the agent's instructions promise, in Central hours (7am and 3pm). */
const ROUNDUP_HOURS_CENTRAL: ReadonlySet<number> = new Set([7, 15]);
const HOUR_MS = 3_600_000;

/** The latest 7am or 3pm Central at or before now. */
export function latestMoonSleepRoundupMs(now: Date): number {
  const hourOf = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    hour: "numeric",
    hourCycle: "h23",
  });
  const top = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS;
  for (let step = 0; step <= 24; step += 1) {
    const at = top - step * HOUR_MS;
    if (ROUNDUP_HOURS_CENTRAL.has(Number(hourOf.format(new Date(at))))) {
      return at;
    }
  }
  return top;
}

function roundupLine(atMs: number): string {
  const hour = Number(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Chicago",
      hour: "numeric",
      hourCycle: "h23",
    }).format(new Date(atMs)),
  );
  const label = hour === 12 ? "noon" : hour > 12 ? `${hour - 12}pm` : `${hour}am`;
  return (
    `Scheduled roundup, ${label} Central: walk queue.md. Refresh every open case older than four hours, ` +
    "any whose order moved and any drafted before a rule change, and close what has been answered."
  );
}

/** The first pass looks back this far; later passes start where the previous one ended. */
const EVENTS_FIRST_LOOKBACK_MS = 10 * 60_000;
const EVENTS_SCAN_LIMIT = 400;
const EVENTS_WATCH_SCAN = 24;
const TURN_BUSY_STATUSES = ["queued", "running"];

function runCreatedMs(run: Record<string, unknown>): number {
  const value = run.created_at;
  const at = typeof value === "number" ? value : Date.parse(asString(value));
  if (!Number.isSafeInteger(at) || !Number.isFinite(new Date(at).getTime())) {
    throw new Error("customer agent source run requires a valid created_at");
  }
  return at;
}

function runJson(
  run: Record<string, unknown>,
  key: "input_json" | "output_json",
): Record<string, unknown> {
  const raw = run[key];
  if (raw && typeof raw === "object") {
    return asObject(raw);
  }
  try {
    return asObject(JSON.parse(asString(raw) || "{}"));
  } catch {
    return {};
  }
}

function runsOf(payload: unknown): Record<string, unknown>[] {
  const runs = asObject(payload).runs;
  if (!Array.isArray(runs)) {
    throw new Error("jobs.runs.list must return a runs array");
  }
  return runs.map((run) => {
    if (!run || typeof run !== "object" || Array.isArray(run)) {
      throw new Error("jobs.runs.list returned an invalid run");
    }
    return asObject(run);
  });
}

/** One intake run as an event line for the agent, or null when it is nothing the agent acts on. */
export function moonSleepAgentEventFromIntake(run: Record<string, unknown>): string | null {
  const output = runJson(run, "output_json");
  const properties = asObject(asObject(runJson(run, "input_json").event).properties);
  const message = asString(output.logical_message_id);
  const loop = asString(asObject(output.loop).loop_id);
  if (!message) {
    return null;
  }
  const where = [
    `message ${message}`,
    asString(output.communication_stream_id)
      ? `stream ${asString(output.communication_stream_id)}`
      : "",
    loop ? `loop ${loop}` : "",
    asString(output.customer_entity_id) ? `customer ${asString(output.customer_entity_id)}` : "",
  ]
    .filter(Boolean)
    .join(", ");
  if (output.admitted === true) {
    const sender = asString(properties.sender_contact_id) || "an unknown sender";
    const mailbox = asString(properties.receiver_contact_id) || "our mail";
    return `New message from ${sender} to ${mailbox} (${where}).`;
  }
  if (asString(output.handoff_to)) {
    return `Casey handed a conversation to Tyler: her reply copied ${asString(output.handoff_to)} (${where}).`;
  }
  return null;
}

/**
 * The event line (Tyler 2026-09-23: "it gets messages sent to it by the ingested subscribed sources"):
 * every few minutes, what the intake admitted, Casey's hand-offs and the order changes the watch marks as
 * waking, since the last pass, go to the agent as one events turn. A turn still running keeps them for the
 * next pass. Paused (config `paused`, the default) it reads nothing and keeps its place.
 */
export async function executeMoonSleepCustomerAgentEvents(
  ctx: JobScriptContext,
): Promise<Record<string, unknown>> {
  const config = asObject(ctx.job.config);
  const intakeJobId = asString(config.intake_job_id);
  const watchJobId = asString(config.watch_job_id);
  const turnJobId = asString(config.turn_job_id);
  if (!intakeJobId || !watchJobId || !turnJobId) {
    throw nonRetryable(
      "customer agent events requires intake_job_id, watch_job_id and turn_job_id in job configuration",
    );
  }
  const own = runsOf(
    await ctx.invoke("jobs.runs.list", {
      job_definition_id: ctx.job.id,
      status: "completed",
      limit: 10,
    }),
  );
  const previous = own
    .filter((run) => asString(run.id) !== ctx.run.id)
    .map((run) => Number(runJson(run, "output_json").cursor_ms) || 0)
    .reduce((max, value) => Math.max(max, value), 0);
  const cursorMs = previous || ctx.now.getTime() - EVENTS_FIRST_LOOKBACK_MS;
  // The refresh roundups ride the event line. The first pass only records where the schedule stands, a
  // paused feeder skips them, and a deferred pass leaves a due one for the next.
  const previousRoundup = own
    .filter((run) => asString(run.id) !== ctx.run.id)
    .map((run) => Number(runJson(run, "output_json").roundup_ms) || 0)
    .reduce((max, value) => Math.max(max, value), 0);
  const dueRoundup = latestMoonSleepRoundupMs(ctx.now);
  const roundupMs = previousRoundup || dueRoundup;
  const roundupDue = previousRoundup > 0 && dueRoundup > previousRoundup;
  if (config.paused !== false) {
    return {
      ok: true,
      no_effect: true,
      paused: true,
      events: 0,
      cursor_ms: cursorMs,
      roundup_ms: dueRoundup,
    };
  }
  for (const status of TURN_BUSY_STATUSES) {
    const busy = runsOf(
      await ctx.invoke("jobs.runs.list", { job_definition_id: turnJobId, status, limit: 1 }),
    );
    if (busy.length > 0) {
      return {
        ok: true,
        no_effect: true,
        deferred: `a turn is ${status}`,
        events: 0,
        cursor_ms: cursorMs,
        roundup_ms: roundupMs,
      };
    }
  }
  async function readPage(jobId: string, limit: number) {
    const runs = runsOf(
      await ctx.invoke("jobs.runs.list", { job_definition_id: jobId, status: "completed", limit }),
    );
    if (runs.length > limit) {
      throw new Error(`customer agent scan of ${jobId} exceeded ${limit} runs`);
    }
    let previousAt = Infinity;
    return runs.map((run) => {
      const at = runCreatedMs(run);
      if (at > previousAt) {
        throw new Error(`customer agent scan of ${jobId} requires newest-first runs`);
      }
      previousAt = at;
      return { run, at };
    });
  }

  const groups = new Map<number, Set<string>>();
  async function scan(
    jobId: string,
    limit: number,
    collect: (run: Record<string, unknown>, lines: Set<string>) => void,
  ) {
    let page = await readPage(jobId, limit);
    if (page.length === limit && page[limit - 1].at > cursorMs) {
      // After a pause, replace the small watch page. A capped reply can look short,
      // so only a row at or before the cursor proves the larger read covered the gap.
      if (limit < EVENTS_SCAN_LIMIT) page = await readPage(jobId, EVENTS_SCAN_LIMIT);
      if (!page.length || page[page.length - 1].at > cursorMs) {
        throw new Error(
          `customer agent scan of ${jobId} cannot prove coverage at ${EVENTS_SCAN_LIMIT} runs`,
        );
      }
    }
    for (const { run, at } of page) {
      if (at <= cursorMs) break;
      const lines = groups.get(at) ?? new Set<string>();
      collect(run, lines);
      groups.set(at, lines);
    }
  }

  await scan(intakeJobId, EVENTS_SCAN_LIMIT, (run, lines) => {
    const line = moonSleepAgentEventFromIntake(run);
    if (line) lines.add(line);
  });
  await scan(watchJobId, EVENTS_WATCH_SCAN, (run, lines) => {
    const output = runJson(run, "output_json");
    if (
      !Array.isArray(output.input_events) ||
      (output.input_events_truncated !== undefined && output.input_events_truncated !== false)
    ) {
      throw new Error("customer agent watch run requires a complete input_events array");
    }
    for (const change of output.input_events) {
      const event = asObject(change);
      if (typeof event.wake !== "boolean") {
        throw new Error("customer agent watch input_events require a boolean wake flag");
      }
      if (!event.wake) continue;
      const order = asString(event.order_reference) || "An order";
      const loop = asString(event.loop_id);
      lines.add(
        `${order}: ${clip(asString(event.summary) || asString(event.change), 300)}${loop ? ` (loop ${loop})` : ""}.`,
      );
    }
  });

  // A timestamp is indivisible across both sources. Quiet and duplicate-only groups cost no slots.
  const budget = MAX_EVENTS - Number(roundupDue);
  const included = new Set<string>();
  let nextCursor = cursorMs;
  for (const [at, lines] of [...groups].sort(([a], [b]) => a - b)) {
    const fresh = [...lines].filter((line) => !included.has(line));
    if (included.size + fresh.length > budget) {
      if (!included.size) {
        throw new Error(`customer agent events at ${at} exceed the ${budget}-line budget`);
      }
      break;
    }
    for (const line of fresh) included.add(line);
    nextCursor = at;
  }
  if (!included.size && !roundupDue) {
    return { ok: true, no_effect: true, events: 0, cursor_ms: nextCursor, roundup_ms: roundupMs };
  }
  const events = [...(roundupDue ? [roundupLine(dueRoundup)] : []), ...included];
  const invoked = asObject(
    await ctx.invoke("jobs.invoke", {
      job_id: turnJobId,
      trigger_source: "moonsleep_customer_agent_events",
      input: { mode: "events", events },
      max_attempts: 2,
      idempotency_key:
        `moonsleep:customer-agent-events:${cursorMs}:${nextCursor}` +
        (roundupDue ? `:roundup-${dueRoundup}` : ""),
    }),
  );
  const turn = asObject(invoked.run);
  if (invoked.ok === false || turn.status === "failed" || turn.status === "cancelled") {
    throw new Error("customer agent turn invocation failed");
  }
  const turnRunId = asString(turn.id).trim();
  if (!turnRunId) {
    throw new Error("customer agent turn invocation requires a nonblank run.id");
  }
  return {
    ok: true,
    no_effect: true,
    events: events.length,
    turn_run_id: turnRunId,
    cursor_ms: nextCursor,
    roundup_ms: roundupDue ? dueRoundup : roundupMs,
    sample: events.slice(0, 5),
  };
}
