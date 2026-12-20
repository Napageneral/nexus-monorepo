import { canonicalJsonSha256 } from "./canonical-json.js";
import { centralDay } from "./central-day.js";
import { isIdempotencyPayloadMismatch } from "./job-acceptance-contract.js";
import {
  inputsLine,
  readMoonSleepSupplyInputs,
  type SupplyInputsHealth,
} from "./moonsleep-supply-inputs.js";
import {
  isMoonSleepSupplyCounterpartyClass,
  MOONSLEEP_SUPPLY_COUNTERPARTY_CLASSES,
  MOONSLEEP_SUPPLY_LOOP_PROFILE,
  MOONSLEEP_SUPPLY_TOPICS,
  type MoonSleepSupplyCounterpartyClass,
} from "./moonsleep-supply-loops-contract.js";
import {
  MOONSLEEP_SUPPLY_CAPABILITIES,
  MOONSLEEP_SUPPLY_DECISIONS,
  MOONSLEEP_SUPPLY_PROPOSAL_KINDS,
  type MoonSleepSupplyDecision,
} from "./moonsleep-supply-turn-contract.js";
import {
  everySupplyReadUnavailable,
  MOONSLEEP_SUPPLY_OPERATIONS_INSPECT_TOOL_NAME,
  normalizeMoonSleepSupplyEnvelope,
} from "./moonsleep-supply-turn.js";
import { updateLoopState } from "./operations-loops.js";
import { asObject, asString, asArray, errorMessage, nonRetryable } from "./operations-values.js";
import { sessionAccess, type SessionAccess, type JobScriptContext } from "./runtime.js";
import { runMoonSleepMainSessionTurn } from "./session-turn.js";

/**
 * The dedicated Supply Chain agent (Tyler 2026-09-23: "rebuild this around the same way the other agent
 * is"): the customer agent's pattern for supply. One Claude Code session on Opus 5.5 a Central day, on the
 * customer agent's host and credential; its role's instructions are its CLAUDE.md and its working state is
 * files in its workspace (queue.md, one file per PI, PO, shipment, Place count or invoice, the casebook of
 * Tyler's rulings), so a fresh session loses nothing. A turn is a batch of events, a roundup or Tyler's
 * words; the agent writes one reading per message it read to outbox/<run id>.json, and each becomes a
 * decision record shaped as the Codex turn's output, so the Supply Desk and its feed read it unchanged.
 * No effect: it reads and proposes, it never sends, pays or changes anything. It replaces the sealed
 * Situation and the Codex turn, which read each message on its own (scorecard 2026-09-23: facts on
 * different threads never met; 6.4M input tokens of re-reads in 47 minutes).
 */
export {
  INTERNAL_MOONSLEEP_SUPPLY_AGENT_DECISION_SCRIPT_PATH,
  INTERNAL_MOONSLEEP_SUPPLY_AGENT_EVENTS_SCRIPT_PATH,
  INTERNAL_MOONSLEEP_SUPPLY_AGENT_TURN_SCRIPT_PATH,
  MOONSLEEP_SUPPLY_AGENT_DECISION_JOB_NAME,
  MOONSLEEP_SUPPLY_AGENT_EVENTS_JOB_NAME,
  MOONSLEEP_SUPPLY_AGENT_TURN_JOB_NAME,
} from "./moonsleep-supply-agent-contract.js";
export const MOONSLEEP_SUPPLY_AGENT_SESSION_PREFIX = "session:moonsleep-supply-operations:claude";
export const MOONSLEEP_SUPPLY_AGENT_MODEL = "claude-cli/claude-opus-5-5";
export const MOONSLEEP_SUPPLY_AGENT_WORKFLOW = "moonsleep_supply_agent_v1";
/** Labels every decision record: the desk and the feed tell the new agent's readings from the Codex turn's. */
export const MOONSLEEP_SUPPLY_AGENT_PROMPT_VERSION = "moonsleep_supply_agent_v1";
const SESSION_ORIGIN = "moonsleep_supply_operations";
/** A roundup reads files and scans for each open subject; it gets most of the job's hour. */
const DEFAULT_REPLY_WAIT_MS = 50 * 60_000;
const MAX_EVENTS = 200;
const MAX_ENTRIES = 200;
const MAX_TEXT = 4_000;
const MAX_COVERED = 20;
const RECORD_ID = /^record_[0-9a-f]{64}$/u;

type Store = Pick<SessionAccess, "listAgentSessions" | "upsertAgentSession">;

function clip(value: string, max = MAX_TEXT): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function stringList(value: unknown, max = 40): string[] {
  return asArray(typeof value === "string" ? [value] : value)
    .map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry)))
    .map((entry) => entry.trim())
    .filter(Boolean)
    .slice(0, max)
    .map((entry) => clip(entry, 1_000));
}

export function moonSleepSupplyAgentSessionId(now: Date): string {
  return `${MOONSLEEP_SUPPLY_AGENT_SESSION_PREFIX}:${centralDay(now)}`;
}

/** Today's session, bound to the agent's role, model and workspace; created on the day's first turn. */
export async function ensureMoonSleepSupplyAgentDaySession(params: {
  store: Store;
  agentEntityId: string;
  workspaceId: string;
  roleConfigId: string;
  modelConfigId: string;
  now: Date;
}): Promise<string> {
  const id = moonSleepSupplyAgentSessionId(params.now);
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

export type MoonSleepSupplyAgentTurnInput = {
  mode: "events" | "roundup" | "message";
  events: string[];
  /**
   * Supply intake runs to read as events, oldest first: the operator's catch-up after a pause and the
   * scorecard replay, written by the same function as the event line's own.
   */
  intake_run_ids: string[];
  /** What this turn is for, when it is not the event line's or the scheduled walk (a first build, a replay). */
  note: string;
  message: string;
  from: string;
};

export function parseMoonSleepSupplyAgentTurnInput(value: unknown): MoonSleepSupplyAgentTurnInput {
  const input = asObject(value);
  const mode = asString(input.mode);
  if (mode !== "events" && mode !== "roundup" && mode !== "message") {
    throw nonRetryable("supply agent turn requires mode events, roundup or message");
  }
  const parsed: MoonSleepSupplyAgentTurnInput = {
    mode,
    events: stringList(input.events, MAX_EVENTS),
    intake_run_ids: stringList(input.intake_run_ids, MAX_EVENTS),
    note: clip(asString(input.note), 2_000),
    message: clip(asString(input.message), 8_000),
    from: clip(asString(input.from), 200),
  };
  if (mode === "events" && parsed.events.length === 0 && parsed.intake_run_ids.length === 0) {
    throw nonRetryable("supply agent events turn carries no events");
  }
  if (mode === "message" && !parsed.message) {
    throw nonRetryable("supply agent message turn carries no message");
  }
  return parsed;
}

const CAPABILITY_MENU = Object.entries(MOONSLEEP_SUPPLY_CAPABILITIES)
  .map(([id, row]) => `${id} ${row.action.toLowerCase()}`)
  .join("; ");

const OUTBOX_CONTRACT = [
  "The outbox file is a JSON array, one entry per message you read this turn (our own sends get none):",
  '{"record_id": the message\'s record id, as the event gives it,',
  ' "covers": [the record ids of earlier messages in the same conversation this reading answers for], or [],',
  ' "platform", "thread_id", "supplier", "counterparty_class", "counterparty_contact" (the address or conversation in <>), "loop_id" (as the event gives them),',
  ' "canonical_subject_id", "topic" (as given, or what you resolved), "case_file": "cases/<subject>.md",',
  ` "decision": one of ${MOONSLEEP_SUPPLY_DECISIONS.join(", ")},`,
  ' "summary": one plain sentence Tyler reads first on the desk: what happened and what it means for our stock, shipments or money, with the numbers, the discrepancy first; in his words, never a row id or words such as canonical, fact, record, turn, proposal or evidence,',
  ' "read": [{"what", "reference"}] each read you relied on (a file page, the thread, stock, payments, a case file) and what it answered,',
  ' "subject": {"canonical_subject_id", "resolved_object", "confidence"},',
  ' "facts": [{"statement", "object", "field", "old", "new", "provenance"}], each change with both values and its source,',
  ` "proposals": [{"proposal_type" (one of: ${MOONSLEEP_SUPPLY_PROPOSAL_KINDS.join(", ")}), "capability" (one of: ${CAPABILITY_MENU}), "summary", "target", "params" (its numbers), "amount", "needs"}],`,
  ' "draft": {"to", "text"} (the supplier or Place message you would send) or null,',
  ` "counterparty_class" is one of: ${MOONSLEEP_SUPPLY_COUNTERPARTY_CLASSES.join(", ")}, place; "topic" is one of: ${MOONSLEEP_SUPPLY_TOPICS.join(", ")},`,
  ' "evidence_references": [every reference read], "policy_rows": [the store row ids relied on]}.',
  "Write it last, after the case files and queue.md. An empty array when you read no message.",
].join("\n");

export function buildMoonSleepSupplyAgentPrompt(
  input: MoonSleepSupplyAgentTurnInput,
  runId: string,
  outboxPath: string,
  day: string,
  inputs: SupplyInputsHealth | null = null,
): string {
  const lines = [`Run ${runId}. MoonSleep Supply Chain, ${day}.`];
  if (inputsLine(inputs)) {
    lines.push(inputsLine(inputs));
  }
  if (input.mode === "events") {
    lines.push(
      ...(input.note ? [input.note] : []),
      `${input.events.length} new events since your last turn:`,
      ...input.events.map((event) => `- ${event}`),
      "Work each one per your instructions: the message and its files first, then what it touches, its subject's case file, the decision, queue.md.",
    );
  } else if (input.mode === "roundup") {
    lines.push(
      "Roundup: read queue.md, then walk every open subject. Refresh any whose facts moved, close what is settled, and read any message that has no reading yet.",
      ...(input.note ? [input.note] : []),
    );
  } else {
    lines.push(
      `Tyler${input.from ? ` (${input.from})` : ""} says:`,
      input.message,
      "Answer him first, in a few short sentences. If his words are a ruling, write it to your memory and to proposals/store-rows.md. If they change a subject, redo it and write a new reading for the message it answers.",
    );
  }
  lines.push(
    `Read with the nex MCP tool ${MOONSLEEP_SUPPLY_OPERATIONS_INSPECT_TOOL_NAME}. When you are done, write ${outboxPath}.`,
    OUTBOX_CONTRACT,
  );
  return lines.join("\n");
}

/** One reading the agent wrote, as the decision job records it. */
export type MoonSleepSupplyAgentOutboxEntry = {
  record_id: string;
  covers: string[];
  case_file: string | null;
  /** The Situation-shaped ids the desk's feed reads a turn by: the message, its thread, loop and subject. */
  situation: Record<string, unknown>;
  envelope: Record<string, unknown>;
};

const ENVELOPE_LIST_KEYS = ["read", "facts", "proposals"] as const;

export function parseMoonSleepSupplyAgentOutbox(text: string): {
  entries: MoonSleepSupplyAgentOutboxEntry[];
  errors: string[];
} {
  const errors: string[] = [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return {
      entries: [],
      errors: [`outbox is not JSON: ${errorMessage(error)}`],
    };
  }
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(asObject(raw).readings)
      ? (asObject(raw).readings as unknown[])
      : null;
  if (!list) {
    return { entries: [], errors: ["outbox is not a JSON array of readings"] };
  }
  const seen = new Set<string>();
  const entries: MoonSleepSupplyAgentOutboxEntry[] = [];
  for (const [index, value] of list.slice(0, MAX_ENTRIES).entries()) {
    const entry = asObject(value);
    const recordId = asString(entry.record_id);
    if (!RECORD_ID.test(recordId)) {
      errors.push(`entry ${index} names no record_id`);
      continue;
    }
    if (seen.has(recordId)) {
      errors.push(`entry ${index} repeats ${recordId}`);
      continue;
    }
    if (!asString(entry.summary)) {
      errors.push(`${recordId}: no summary`);
      continue;
    }
    // A list that is not a list is a malformed reading, not an empty one: a needs_tyler reading with its
    // proposals as an object must never record as "nothing" (the Codex turn's rule).
    const notLists = ENVELOPE_LIST_KEYS.filter(
      (key) => entry[key] !== undefined && entry[key] !== null && !Array.isArray(entry[key]),
    );
    if (notLists.length > 0) {
      errors.push(`${recordId}: ${notLists.join(", ")} must be arrays`);
      continue;
    }
    seen.add(recordId);
    const covers = stringList(entry.covers, MAX_COVERED).filter(
      (id) => RECORD_ID.test(id) && id !== recordId,
    );
    const platform = asString(entry.platform) || null;
    const situation = {
      triggering_record_id: recordId,
      loop_id: asString(entry.loop_id) || null,
      supplier: asString(entry.supplier) || null,
      counterparty_class: asString(entry.counterparty_class) || null,
      counterparty_contact: asString(entry.counterparty_contact) || null,
      canonical_subject_id:
        asString(entry.canonical_subject_id) ||
        asString(asObject(entry.subject).canonical_subject_id) ||
        null,
      topic: asString(entry.topic) || null,
      thread: { platform, thread_id: asString(entry.thread_id) || null },
      // The messages this reading answers for: the desk closes an unread message a later reading's
      // thread carries (supplyDeskModel), so a burst reads as one decision.
      thread_records: [recordId, ...covers].map((id) => ({ record_id: id })),
    };
    const envelope: Record<string, unknown> = {
      decision: asString(entry.decision),
      summary: asString(entry.summary),
      read: asArray(entry.read),
      subject: entry.subject ?? null,
      facts: asArray(entry.facts),
      proposals: asArray(entry.proposals),
      draft: entry.draft ?? null,
      counterparty_class: asString(entry.counterparty_class),
      topic: asString(entry.topic),
      evidence_references: asArray(entry.evidence_references),
      policy_rows: asArray(entry.policy_rows),
    };
    entries.push({
      record_id: recordId,
      covers,
      case_file: asString(entry.case_file) || null,
      situation,
      envelope,
    });
  }
  return { entries, errors };
}

type AgentTurnConfig = {
  agent_entity_id: string;
  workspace_id: string;
  workspace_dir: string;
  role_config_id: string;
  model_config_id: string;
  decision_job_id: string;
  reply_wait_ms: number;
  /** The supply intake: each reading is keyed by the ids it recorded for the message. */
  intake_job_id: string;
};

function parseAgentTurnConfig(value: Record<string, unknown>): AgentTurnConfig {
  const config = {
    agent_entity_id: asString(value.agent_entity_id),
    workspace_id: asString(value.workspace_id),
    workspace_dir: asString(value.workspace_dir),
    role_config_id: asString(value.role_config_id),
    model_config_id: asString(value.model_config_id),
    decision_job_id: asString(value.decision_job_id),
    reply_wait_ms: Number(value.reply_wait_ms) || DEFAULT_REPLY_WAIT_MS,
    intake_job_id: asString(value.intake_job_id),
  };
  for (const [key, entry] of Object.entries(config)) {
    if (entry === "" && key !== "intake_job_id") {
      throw nonRetryable(`supply agent turn requires ${key} in job configuration`);
    }
  }
  return config;
}

export type MoonSleepSupplyAgentTurnDeps = {
  store?: Store;
  runTurn?: typeof runMoonSleepMainSessionTurn;
  readOutbox?: () => Promise<string>;
  prepare?: typeof prepareWorkspace;
  readInputs?: typeof readMoonSleepSupplyInputs;
  inputsSnapshot?: typeof turnInputsSnapshot;
};

type Prepared = {
  session_dir: string;
  seeded: string[];
  links: { linked: string[]; kept: string[] };
};

// The owner resolves both directories from the authenticated job and session.
// Seed missing files only, keep existing notes and link the day session before sending.
async function prepareWorkspace(ctx: JobScriptContext, session_id: string): Promise<Prepared> {
  const prepared = await ctx.invoke<Prepared>("moonsleep.supply_operations.workspace.prepare", {
    session_id,
    directories: ["casebook", "cases", "memory", "outbox", "proposals", "tools"],
    queue_seed:
      "# Open supply subjects\n\nOne line per open subject: what it is, whose move it is, what is pending, the next date, its case file.\n",
    overwrite: false,
  });
  if (!prepared.session_dir || !prepared.links || !Array.isArray(prepared.seeded)) {
    throw new Error("Supply workspace preparation failed");
  }
  return prepared;
}

// Read the snapshot first. On a miss the owner atomically keeps the first complete
// value under this run and returns the winner, including on concurrent attempts.
export async function turnInputsSnapshot(
  ctx: JobScriptContext,
  read: () => Promise<SupplyInputsHealth>,
): Promise<SupplyInputsHealth> {
  const method = "moonsleep.supply_operations.workspace.inputs";
  const run = { run_id: ctx.run.id };
  function snapshot(value: unknown): SupplyInputsHealth {
    const { read, stalled, note } = asObject(value);
    if (
      (read !== "ok" && read !== "unavailable") ||
      typeof note !== "string" ||
      [...note].length > 500 ||
      !Array.isArray(stalled) ||
      stalled.length > 10 ||
      stalled.some((item) => typeof item !== "string" || !item || [...item].length > 1000)
    ) {
      throw new Error("Invalid Supply inputs");
    }
    return { read, stalled, note };
  }
  const saved = await ctx.invoke<{ inputs: unknown }>(method, run);
  if (saved.inputs !== null) {
    return snapshot(saved.inputs);
  }
  const result = await ctx.invoke<{ inputs: unknown }>(method, {
    ...run,
    inputs: snapshot(await read()),
  });
  if (result.inputs == null) throw new Error("Supply inputs snapshot was not sealed");
  return snapshot(result.inputs);
}

/**
 * jobs.invoke under a key, where a refusal for a different payload means the key is held: an earlier
 * attempt of this run admitted it (its envelope names that attempt). The holder is found by the key.
 */
async function invokeOrFindHolder(
  ctx: JobScriptContext,
  params: { job_id: string; idempotency_key: string } & Record<string, unknown>,
): Promise<{ runId: string | null; held: boolean }> {
  try {
    const invoked = asObject(await ctx.invoke("jobs.invoke", params));
    return { runId: asString(asObject(invoked.run).id) || null, held: false };
  } catch (error) {
    if (!isIdempotencyPayloadMismatch(error)) {
      throw error;
    }
    const holder = (
      await listRuns(ctx, {
        job_definition_id: params.job_id,
        idempotency_key: params.idempotency_key,
        limit: 1,
      })
    )[0];
    if (
      !holder ||
      !asString(holder.id) ||
      (params.trigger_source === "moonsleep_supply_agent_turn" &&
        canonicalJsonSha256(runJson(holder, "input_json")) !== canonicalJsonSha256(params.input))
    ) {
      throw error;
    }
    return { runId: asString(holder.id), held: true };
  }
}

/**
 * The intake runs a turn was given, as event lines in the order the messages were sent (a re-read or a
 * backfill runs the intake long after the message); what is not a message is reported.
 */
async function eventsFromIntakeRuns(
  ctx: JobScriptContext,
  runIds: readonly string[],
): Promise<{ lines: string[]; errors: string[] }> {
  const found: Array<{ at: number; line: string }> = [];
  const errors: string[] = [];
  for (const runId of runIds) {
    try {
      const run = asObject(asObject(await ctx.invoke("jobs.runs.get", { id: runId })).run);
      const line = moonSleepSupplyAgentEventFromIntake(run);
      if (line) {
        found.push({ at: messageSentMs(run), line });
      } else {
        errors.push(`${runId}: not an admitted supply message or our own send`);
      }
    } catch (error) {
      errors.push(`${runId}: ${errorMessage(error)}`);
    }
  }
  return { lines: found.toSorted((a, b) => a.at - b.at).map((entry) => entry.line), errors };
}

export async function executeMoonSleepSupplyAgentTurn(
  ctx: JobScriptContext,
  deps: MoonSleepSupplyAgentTurnDeps = {},
): Promise<Record<string, unknown>> {
  const given = parseMoonSleepSupplyAgentTurnInput(ctx.input);
  const config = parseAgentTurnConfig(asObject(ctx.job.config));
  const fromIntake = await eventsFromIntakeRuns(ctx, given.intake_run_ids);
  const input = { ...given, events: [...given.events, ...fromIntake.lines].slice(0, MAX_EVENTS) };
  if (input.mode === "events" && input.events.length === 0) {
    throw nonRetryable(
      `supply agent events turn carries no events: ${fromIntake.errors.slice(0, 5).join("; ")}`,
    );
  }
  const store = deps.store ?? sessionAccess(ctx);
  const sessionId = await ensureMoonSleepSupplyAgentDaySession({
    store,
    agentEntityId: config.agent_entity_id,
    workspaceId: config.workspace_id,
    roleConfigId: config.role_config_id,
    modelConfigId: config.model_config_id,
    now: ctx.now,
  });
  const {
    session_dir: sessionDir,
    seeded,
    links,
  } = await (deps.prepare ?? prepareWorkspace)(ctx, sessionId);
  const inputs = await (deps.inputsSnapshot ?? turnInputsSnapshot)(ctx, () =>
    (deps.readInputs ?? readMoonSleepSupplyInputs)(ctx),
  );
  const outboxRelative = `outbox/${ctx.run.id}.json`;
  const prompt = buildMoonSleepSupplyAgentPrompt(
    input,
    ctx.run.id,
    outboxRelative,
    centralDay(ctx.now),
    inputs,
  );
  const turn = await (deps.runTurn ?? runMoonSleepMainSessionTurn)(ctx, {
    sessionId,
    prompt,
    workflow: MOONSLEEP_SUPPLY_AGENT_WORKFLOW,
    runContext: {
      no_effect: true,
      mode: input.mode,
      prompt_version: MOONSLEEP_SUPPLY_AGENT_PROMPT_VERSION,
    },
    replyWaitMs: config.reply_wait_ms,
  });
  let outboxText: string;
  try {
    outboxText = deps.readOutbox
      ? await deps.readOutbox()
      : (
          await ctx.invoke<{ text: string }>("moonsleep.supply_operations.workspace.outbox", {
            run_id: ctx.run.id,
            session_id: sessionId,
          })
        ).text;
    if (typeof outboxText !== "string") throw new Error("Missing outbox");
  } catch (cause) {
    throw new Error("Supply outbox unavailable for " + ctx.run.id, { cause });
  }
  const outbox = parseMoonSleepSupplyAgentOutbox(outboxText);
  if (!outbox.entries.length || outbox.errors.length) {
    throw new Error("Supply turn requires a complete outbox before reconciliation");
  }
  const turnId = asString(asObject(turn.reply).turnId) || null;
  const decisions: Record<string, unknown>[] = [];
  const errors = [...fromIntake.errors, ...outbox.errors];
  const unrecorded: string[] = [];
  for (const entry of outbox.entries) {
    try {
      const situation = withIntakeIds(
        entry.situation,
        await intakeIdsOfRecord(ctx, config.intake_job_id, entry.record_id),
      );
      const recorded = await invokeOrFindHolder(ctx, {
        job_id: config.decision_job_id,
        trigger_source: "moonsleep_supply_agent_turn",
        input: {
          record_id: entry.record_id,
          situation,
          envelope: entry.envelope,
          covers: entry.covers,
          case_file: entry.case_file,
          inputs,
          source_run_id: ctx.run.id,
          session_id: turn.sessionId,
          turn_id: turnId,
          model: MOONSLEEP_SUPPLY_AGENT_MODEL,
        },
        max_attempts: 2,
        idempotency_key: `moonsleep:supply-agent-decision:${ctx.run.id}:${entry.record_id}`,
      });
      if (!recorded.runId) throw new Error("Missing Supply decision admission");
      decisions.push({
        record_id: entry.record_id,
        decision_run_id: recorded.runId,
        decision: asString(entry.envelope.decision) || null,
        ...(recorded.held ? { admitted_earlier: true } : {}),
      });
    } catch (error) {
      unrecorded.push(`${entry.record_id}: ${errorMessage(error)}`);
    }
  }
  if (unrecorded.length > 0) {
    // A reading that was never recorded is lost to the desk: the retry re-attaches to this same agent
    // turn (its key is this run), reads the outbox again and records under the same keys, the readings
    // already admitted found as held (Codex on this PR).
    throw new Error(
      `supply agent turn could not record ${unrecorded.length} of ${outbox.entries.length} readings: ${unrecorded.slice(0, 5).join("; ")}`,
    );
  }
  return {
    ok: true,
    no_effect: true,
    mode: input.mode,
    session_id: turn.sessionId,
    turn_id: turnId,
    model: MOONSLEEP_SUPPLY_AGENT_MODEL,
    session_dir: sessionDir,
    working_files: links,
    workspace_seeded: seeded,
    inputs,
    events_given: input.events.length,
    outbox: outboxRelative,
    outbox_entries: outbox.entries.length,
    decisions,
    reply: clip(asString(asObject(turn.reply).text), 4_000),
    errors: errors.slice(0, 50),
  };
}

/**
 * The reading on the message's loop, as the Codex turn recorded it: the decision as the triage word, the
 * run, and the ball to Tyler when the reading needs him. Bookkeeping only; a refusal is reported.
 */
async function recordReadingOnLoop(
  ctx: JobScriptContext,
  params: {
    loopId: string | null;
    agentEntityId: string;
    recordId: string;
    decision: MoonSleepSupplyDecision;
    counterpartyClass: MoonSleepSupplyCounterpartyClass | null;
  },
): Promise<Record<string, unknown>> {
  if (!params.loopId) {
    return { loop_id: null, skipped: "no loop on the message" };
  }
  if (!params.agentEntityId) {
    return { loop_id: params.loopId, skipped: "no loop actor in job configuration" };
  }
  try {
    const state = await updateLoopState(ctx, MOONSLEEP_SUPPLY_LOOP_PROFILE, {
      loopId: params.loopId,
      agentEntityId: params.agentEntityId,
      patch: {
        ...(params.decision === "needs_tyler" ? { ball: "tyler" as const } : {}),
        ...(params.counterpartyClass ? { counterparty_class: params.counterpartyClass } : {}),
        last_triage: params.decision,
        last_investigation_run_id: ctx.run.id,
      },
      evidenceRecordId: params.recordId,
      idempotencyKey: `${params.loopId}:agent-reading:${ctx.run.id}`,
    });
    return {
      loop_id: params.loopId,
      ball: state?.ball ?? null,
      state_revision: state?.attachment_revision ?? null,
    };
  } catch (error) {
    const message = errorMessage(error);
    ctx.log.warn(
      `supply agent loop bookkeeping failed for ${params.loopId} (run ${ctx.run.id}): ${message}`,
    );
    throw error;
  }
}

/**
 * One reading as the agent wrote it, recorded in the Codex turn's output shape (proposal, decision, the
 * Situation's ids on the input) so the Supply Desk and its feed read it unchanged. No effect beyond the
 * loop's bookkeeping.
 */
/**
 * The message's ids as the intake recorded them (supplier, class, contact, loop, subject, topic, thread),
 * over the agent's own words: the card is keyed by what the intake saw, never by a typo in an outbox.
 * Null when the intake run cannot be read; the agent's values stand then.
 */
export async function intakeIdsOfRecord(
  ctx: JobScriptContext,
  intakeJobId: string,
  recordId: string,
): Promise<Record<string, unknown> | null> {
  if (!intakeJobId) {
    return null;
  }
  try {
    const runs = (
      await listRuns(ctx, {
        job_definition_id: intakeJobId,
        record_id: recordId,
        status: "completed",
        limit: 5,
      })
    ).filter((run) => {
      const output = runJson(run, "output_json");
      return output.admitted === true || asString(output.skip_reason) === "outbound_history_only";
    });
    const run = runs.toSorted((a, b) => runCreatedMs(b) - runCreatedMs(a))[0];
    if (!run) {
      return null;
    }
    const output = runJson(run, "output_json");
    const properties = asObject(asObject(runJson(run, "input_json").event).properties);
    const loop = asObject(output.loop);
    return {
      loop_id: asString(loop.error) ? null : asString(loop.loop_id) || null,
      supplier: asString(output.supplier) || null,
      counterparty_class: asString(output.counterparty_class) || null,
      counterparty_contact:
        asString(output.counterparty_contact) || asString(properties.sender_contact_id) || null,
      canonical_subject_id: asString(output.canonical_subject_id) || null,
      topic: asString(output.topic) || null,
      platform: asString(output.platform) || asString(properties.platform) || null,
      thread_id: asString(properties.thread_id) || null,
      intake_run_id: asString(run.id) || null,
    };
  } catch (error) {
    ctx.log.warn(
      `supply agent decision could not read the intake run of ${recordId}: ${errorMessage(error)}`,
    );
    return null;
  }
}

/** The reading's Situation with the intake's ids over the agent's (the agent's stand where the intake has none). */
export function withIntakeIds(
  situation: Record<string, unknown>,
  ids: Record<string, unknown> | null,
): Record<string, unknown> {
  if (!ids) {
    return { ...situation, ids_from: "agent" };
  }
  const thread = asObject(situation.thread);
  const pick = (key: string) => ids[key] ?? situation[key] ?? null;
  return {
    ...situation,
    loop_id: ids.loop_id ?? null,
    supplier: pick("supplier"),
    counterparty_class: pick("counterparty_class"),
    counterparty_contact: pick("counterparty_contact"),
    canonical_subject_id: pick("canonical_subject_id"),
    topic: pick("topic"),
    thread: {
      platform: ids.platform ?? thread.platform ?? null,
      thread_id: ids.thread_id ?? thread.thread_id ?? null,
    },
    intake_run_id: ids.intake_run_id ?? null,
    ids_from: "intake",
  };
}

function inputsOf(value: unknown): SupplyInputsHealth | null {
  const inputs = asObject(value);
  if (!asString(inputs.read)) {
    return null;
  }
  return {
    read: asString(inputs.read) === "ok" ? "ok" : "unavailable",
    stalled: stringList(inputs.stalled, 10),
    note: clip(asString(inputs.note), 500),
  };
}

export async function executeMoonSleepSupplyAgentDecision(
  ctx: JobScriptContext,
): Promise<Record<string, unknown>> {
  const input = asObject(ctx.input);
  const recordId = asString(input.record_id);
  const given = asObject(input.situation);
  const envelope = asObject(input.envelope);
  if (!RECORD_ID.test(recordId) || !asString(envelope.summary)) {
    throw nonRetryable("supply agent decision requires record_id and an envelope with a summary");
  }
  if (asString(given.triggering_record_id) !== recordId) {
    throw nonRetryable("supply agent decision situation names another message");
  }
  const normalized = normalizeMoonSleepSupplyEnvelope(envelope);
  if (everySupplyReadUnavailable(normalized.read)) {
    // The Codex turn's rule (2026-09-18: a dead login recorded nine real asks as "nothing"): a reading
    // on no evidence is a failed reading, never a decision.
    throw nonRetryable(
      `supply agent reading read no evidence: all ${normalized.read.length} reads came back unavailable (${asString(normalized.read[0]?.reference).slice(0, 120)})`,
    );
  }
  const situation = given;
  const loopId = asString(situation.loop_id) || null;
  // Who the counterparty is comes from the intake's sender registry when the intake recorded the message;
  // the reader's own word stands only without it (Codex on #939). The reader's topic stays its own, as the
  // Codex turn's did: reading the message can place it better than the intake's keywords.
  const intakeClass = situation.ids_from === "intake" ? asString(situation.counterparty_class) : "";
  const counterpartyClass =
    intakeClass || normalized.counterparty_class || asString(situation.counterparty_class) || null;
  const loop = await recordReadingOnLoop(ctx, {
    loopId,
    agentEntityId: asString(asObject(ctx.job.config).loop_actor_entity_id),
    recordId,
    decision: normalized.decision,
    counterpartyClass: isMoonSleepSupplyCounterpartyClass(counterpartyClass)
      ? counterpartyClass
      : normalized.counterparty_class,
  });
  const covered = asArray(situation.thread_records)
    .map((row) => asString(asObject(row).record_id))
    .filter(Boolean);
  const proposal = {
    status: "pending_review",
    decision: normalized.decision,
    decision_raw: normalized.decision_raw,
    summary: normalized.summary,
    read: normalized.read,
    facts: normalized.facts,
    proposals: normalized.proposals,
    draft: normalized.draft,
    subject: normalized.subject,
    counterparty_class: counterpartyClass,
    topic: normalized.topic ?? (asString(situation.topic) || null),
    policy_rows: normalized.policy_rows,
    evidence_references: Array.from(new Set([...covered, ...normalized.evidence_references]))
      .filter(Boolean)
      .toSorted(),
    envelope,
    envelope_parse_error: null,
    narrative: null,
    supplier: asString(situation.supplier) || null,
    loop_id: loopId,
    canonical_subject_id: asString(situation.canonical_subject_id) || null,
    case_file: asString(input.case_file) || null,
  };
  const covers = stringList(input.covers, MAX_COVERED);
  return {
    ok: true,
    no_effect: true,
    effects_allowed: false,
    supplier: asString(situation.supplier) || null,
    loop_id: loopId,
    canonical_subject_id: proposal.canonical_subject_id,
    topic: proposal.topic,
    triggering_record_id: recordId,
    supply_agent_session_id: asString(input.session_id) || null,
    agent_turn_ids: asString(input.turn_id) ? [asString(input.turn_id)] : [],
    source_run_id: asString(input.source_run_id) || null,
    model: asString(input.model) || MOONSLEEP_SUPPLY_AGENT_MODEL,
    prompt_version: MOONSLEEP_SUPPLY_AGENT_PROMPT_VERSION,
    // What was down when the turn ran; the card says the reading was made without it.
    inputs: inputsOf(input.inputs),
    burst_folded_record_ids: covers,
    decision: proposal.decision,
    proposal,
    proposal_sha256: canonicalJsonSha256(proposal),
    loop,
    evidence_cutoff: ctx.now.toISOString(),
  };
}

/** The supply roundup the agent's instructions promise, in Central hours (7am; Tyler's call 2026-09-23). */
const ROUNDUP_HOURS_CENTRAL: ReadonlySet<number> = new Set([7]);
const HOUR_MS = 3_600_000;

const centralHour = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago",
  hour: "numeric",
  hourCycle: "h23",
});

/** The latest roundup hour (Central) at or before now. */
export function latestMoonSleepSupplyRoundupMs(now: Date): number {
  const top = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS;
  for (let step = 0; step <= 24; step += 1) {
    const at = top - step * HOUR_MS;
    if (ROUNDUP_HOURS_CENTRAL.has(Number(centralHour.format(new Date(at))))) {
      return at;
    }
  }
  return top;
}

function roundupLine(atMs: number): string {
  const hour = Number(centralHour.format(new Date(atMs)));
  const label = hour === 12 ? "noon" : hour > 12 ? `${hour - 12}pm` : `${hour}am`;
  return (
    `Scheduled roundup, ${label} Central: walk queue.md. Refresh every open subject whose facts moved, ` +
    "anything waiting on a date that has passed, and anything read before a rule change; close what is settled."
  );
}

const SUPPLIER_LABELS: Readonly<Record<string, string>> = {
  surewal: "Surewal",
  gap: "GAP",
  vistaprint: "Vistaprint",
  hqts: "HQTS",
  lapillow: "LA Pillow",
  borden: "Borden",
};

function runCreatedMs(run: Record<string, unknown>): number {
  const value = run.created_at;
  return typeof value === "number" ? value : Date.parse(asString(value)) || 0;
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

async function listRuns(ctx: JobScriptContext, query: Record<string, unknown>) {
  const payload = await ctx.invoke("jobs.runs.list", query);
  return asArray(asObject(payload).runs).map(asObject);
}

function isoFromMs(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? new Date(value).toISOString() : "";
}

const MESSAGE_CHANGES: ReadonlySet<string> = new Set([
  "alibaba_message",
  "message_admitted",
  "alibaba_our_send",
  "our_send",
]);

/**
 * One supply intake run as an event line for the agent: an admitted message from a supplier or a Place,
 * or our own send (the agent notes what we said in the subject's file). Anything else (an auto-reply, a
 * duplicate, history, a fan-out) is null.
 */
export function moonSleepSupplyAgentEventFromIntake(run: Record<string, unknown>): string | null {
  const output = runJson(run, "output_json");
  const properties = asObject(asObject(runJson(run, "input_json").event).properties);
  const recordId = asString(output.source_record_id) || asString(properties.record_id);
  const admitted = output.admitted === true;
  const ourSend = asString(output.skip_reason) === "outbound_history_only";
  if (!RECORD_ID.test(recordId) || (!admitted && !ourSend)) {
    return null;
  }
  const loop = asObject(output.loop);
  // A loop id is only trusted when bookkeeping finished (the intake's own rule).
  const loopId = asString(loop.error) ? "" : asString(loop.loop_id);
  const supplier = asString(output.supplier);
  const contact = asString(output.counterparty_contact) || asString(properties.sender_contact_id);
  const who = [SUPPLIER_LABELS[supplier] ?? supplier, contact ? `<${contact}>` : ""]
    .filter(Boolean)
    .join(" ");
  const events = asArray(output.input_events).map((event) => asObject(event));
  const main = events.find((event) => MESSAGE_CHANGES.has(asString(event.change)));
  const platform = asString(output.platform) || asString(properties.platform) || "gmail";
  const threadId = asString(properties.thread_id);
  const at = isoFromMs(properties.timestamp) || isoFromMs(main?.at);
  const where = [
    `record ${recordId}`,
    `${platform}${threadId ? ` thread ${threadId}` : ""}`,
    loopId ? `loop ${loopId}` : "",
    asString(output.canonical_subject_id) ? `subject ${asString(output.canonical_subject_id)}` : "",
    asString(output.topic) ? `topic ${asString(output.topic)}` : "",
    at ? `sent ${at}` : "",
  ]
    .filter(Boolean)
    .join(", ");
  const summary = clip(asString(main?.summary), 240);
  if (ourSend) {
    return `We sent ${who || "a supplier"} a message (${where}): ${JSON.stringify(summary)}. No reading; note in its subject's file what we said, asked or approved.`;
  }
  const cls = asString(output.counterparty_class);
  const newSender = events.some((event) => asString(event.change) === "new_sender_seen");
  return `New message from ${who || "an unknown sender"}${cls ? ` (${cls})` : ""}${newSender ? ", a sender we have not seen before" : ""} (${where}): ${JSON.stringify(summary)}.`;
}

/** The first pass looks back this far; later passes start where the previous one ended. */
const EVENTS_FIRST_LOOKBACK_MS = 10 * 60_000;
/** One page of the intake's completed runs; newest created first. */
const EVENTS_INTAKE_PAGE = 200;
/** About three weeks of intake: a deeper backlog is a catch-up turn's, never a silent skip. */
const EVENTS_INTAKE_MAX_PAGES = 50;
/**
 * Paging stops once a page was created this long before the cursor. A run created earlier that completes
 * later was open at an earlier pass, and that pass named it in pending_intake_ids: it is read by id.
 */
const EVENTS_COMPLETION_SLACK_MS = 60 * 60_000;
const RUN_OPEN_STATUSES = ["queued", "running"];
/** Open intake runs named per status (the runtime's largest page); more is a flood the pass waits out. */
const EVENTS_OPEN_LIMIT = 1_000;
/** The runs carried from pass to pass: everything seen open, and what completed but did not fit. */
const EVENTS_TRACKED_LIMIT = 2_000;
const TURN_BUSY_STATUSES = RUN_OPEN_STATUSES;
const EVENTS_TRIGGER = "moonsleep_supply_agent_events";

/** Where the event line stands: the newest completion it accounted for, and the runs completed at that instant. */
type EventCursor = { ms: number; ids: string[] };

/** When the message itself was sent: the intake's event timestamp, else its input event, else the run. */
function messageSentMs(run: Record<string, unknown>): number {
  const properties = asObject(asObject(runJson(run, "input_json").event).properties);
  const stamp = properties.timestamp;
  if (typeof stamp === "number" && Number.isFinite(stamp)) {
    return stamp;
  }
  const event = asArray(runJson(run, "output_json").input_events)
    .map((entry) => asObject(entry))
    .find((entry) => MESSAGE_CHANGES.has(asString(entry.change)));
  return typeof event?.at === "number" && Number.isFinite(event.at) ? event.at : runCreatedMs(run);
}

function runCompletedMs(run: Record<string, unknown>): number {
  const value = run.completed_at;
  const completed = typeof value === "number" ? value : Date.parse(asString(value)) || 0;
  return completed || runCreatedMs(run);
}

function laterCursor(a: EventCursor, b: EventCursor): EventCursor {
  if (b.ms > a.ms) {
    return b;
  }
  if (b.ms === a.ms) {
    return { ms: a.ms, ids: [...new Set([...a.ids, ...b.ids])] };
  }
  return a;
}

function cursorOf(value: Record<string, unknown>, msKey: string, idsKey: string): EventCursor {
  const ids = value[idsKey] ?? [];
  if (
    !Array.isArray(ids) ||
    ids.length > EVENTS_INTAKE_PAGE * EVENTS_INTAKE_MAX_PAGES ||
    ids.some((id) => typeof id !== "string" || !id || id !== id.trim() || id.length > 200)
  ) {
    throw new Error("Invalid Supply event cursor");
  }
  return { ms: Number(value[msKey]) || 0, ids: [...new Set<string>(ids)] };
}

function isAfter(run: Record<string, unknown>, cursor: EventCursor): boolean {
  const at = runCompletedMs(run);
  return at > cursor.ms || (at === cursor.ms && !cursor.ids.includes(asString(run.id)));
}

/**
 * The event line: every five minutes, the supplier and Place messages the intake admitted and our own
 * sends that completed since the last pass go to the agent as one events turn, with the 7am roundup when
 * it is due. The cursor is the intake runs' completion (a run created earlier but finished later is never
 * skipped), and it only moves past the runs a turn was given: an overflow waits for the next pass. The
 * turn's own input carries the cursor, so a pass that admitted a turn and died before recording it is
 * reconciled from that turn, never sent twice. A turn still queued or running keeps new events for the
 * next pass. Paused (config `paused`, the default) it reads nothing, and its cursor moves to now so a
 * later unpause starts fresh: a pause's backlog is an operator catch-up turn's, never one giant events turn.
 */
export async function executeMoonSleepSupplyAgentEvents(
  ctx: JobScriptContext,
): Promise<Record<string, unknown>> {
  const config = asObject(ctx.job.config);
  const intakeJobId = asString(config.intake_job_id);
  const turnJobId = asString(config.turn_job_id);
  if (!intakeJobId || !turnJobId) {
    throw nonRetryable(
      "supply agent events requires intake_job_id and turn_job_id in job configuration",
    );
  }
  const dueRoundup = latestMoonSleepSupplyRoundupMs(ctx.now);
  if (config.paused !== false) {
    return {
      ok: true,
      no_effect: true,
      paused: true,
      events: 0,
      cursor_ms: ctx.now.getTime(),
      cursor_ids: [],
      roundup_ms: dueRoundup,
    };
  }
  let cursor: EventCursor = { ms: 0, ids: [] };
  let previousRoundup = 0;
  // The intake runs still open at the newest pass: read by id, whenever they were created.
  let tracked: string[] | null = null;
  for (const run of await listRuns(ctx, {
    job_definition_id: ctx.job.id,
    status: "completed",
    limit: 10,
  })) {
    if (asString(run.id) === ctx.run.id) {
      continue;
    }
    const output = runJson(run, "output_json");
    cursor = laterCursor(cursor, cursorOf(output, "cursor_ms", "cursor_ids"));
    previousRoundup = Math.max(previousRoundup, Number(output.roundup_ms) || 0);
    tracked ??= stringList(output.pending_intake_ids, EVENTS_TRACKED_LIMIT);
  }
  // The turns this line admitted are the durable checkpoint: their inputs name what they were given.
  for (const run of await listRuns(ctx, {
    job_definition_id: turnJobId,
    trigger_source: EVENTS_TRIGGER,
    limit: 10,
  })) {
    const input = runJson(run, "input_json");
    cursor = laterCursor(cursor, cursorOf(input, "event_cursor_ms", "event_cursor_ids"));
    previousRoundup = Math.max(previousRoundup, Number(input.roundup_ms) || 0);
  }
  if (cursor.ms === 0) {
    cursor = { ms: ctx.now.getTime() - EVENTS_FIRST_LOOKBACK_MS, ids: [] };
  }
  const trackedIds = tracked ?? [];
  // The first pass only records where the schedule stands; a deferred pass leaves a due one for the next.
  const roundupMs = previousRoundup || dueRoundup;
  const roundupDue = previousRoundup > 0 && dueRoundup > previousRoundup;
  const deferred = (reason: string, ids: string[]) => ({
    ok: true,
    no_effect: true,
    deferred: reason,
    events: 0,
    cursor_ms: cursor.ms,
    cursor_ids: cursor.ids,
    roundup_ms: roundupMs,
    pending_intake_ids: ids,
  });
  for (const status of TURN_BUSY_STATUSES) {
    const busy = await listRuns(ctx, { job_definition_id: turnJobId, status, limit: 1 });
    if (busy.length > 0) {
      return deferred(`a turn is ${status}`, trackedIds);
    }
  }
  // Open first, then completed: a run that completes between the two reads is in the scan or read by id.
  const open = new Set<string>();
  for (const status of RUN_OPEN_STATUSES) {
    const runs = await listRuns(ctx, {
      job_definition_id: intakeJobId,
      status,
      limit: EVENTS_OPEN_LIMIT,
    });
    for (const run of runs) {
      if (asString(run.id)) {
        open.add(asString(run.id));
      }
    }
    if (runs.length >= EVENTS_OPEN_LIMIT) {
      // More open runs than it can name: a backfill or a stalled worker. Nothing moves until it drains, and
      // every run seen open is carried, so one that completes late is still read by id (Codex on #939).
      return deferred(
        `${EVENTS_OPEN_LIMIT}+ intake runs ${status}`,
        [...new Set([...trackedIds, ...open])].slice(0, EVENTS_TRACKED_LIMIT),
      );
    }
  }
  const pending: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  const consider = (run: Record<string, unknown>) => {
    const id = asString(run.id);
    const status = asString(run.status) || "completed";
    if (id && !seen.has(id) && status === "completed" && isAfter(run, cursor)) {
      seen.add(id);
      pending.push(run);
    }
  };
  let reachedCursor = false;
  for (let page = 0; page < EVENTS_INTAKE_MAX_PAGES; page += 1) {
    const runs = await listRuns(ctx, {
      job_definition_id: intakeJobId,
      status: "completed",
      limit: EVENTS_INTAKE_PAGE,
      offset: page * EVENTS_INTAKE_PAGE,
    });
    for (const run of runs) {
      consider(run);
    }
    const oldest = runs.reduce((min, run) => Math.min(min, runCreatedMs(run)), Infinity);
    if (runs.length < EVENTS_INTAKE_PAGE || oldest < cursor.ms - EVENTS_COMPLETION_SLACK_MS) {
      reachedCursor = true;
      break;
    }
  }
  if (!reachedCursor) {
    // Taking any of it would move the cursor past runs never read (Codex on #939): stop and say how to go on.
    throw nonRetryable(
      `supply agent events: more than ${EVENTS_INTAKE_MAX_PAGES * EVENTS_INTAKE_PAGE} intake runs since the cursor; pause and unpause the event line and give the window to an operator catch-up turn`,
    );
  }
  for (const id of trackedIds) {
    if (seen.has(id) || open.has(id)) {
      continue;
    }
    // A tracked run that cannot be read fails the pass: moving the cursor past it would drop it (Codex on
    // #939). The next pass reads it again from the same place.
    consider(asObject(asObject(await ctx.invoke("jobs.runs.get", { id })).run));
  }
  pending.sort(
    (a, b) => runCompletedMs(a) - runCompletedMs(b) || asString(a.id).localeCompare(asString(b.id)),
  );
  // Take runs in completion order while the lines fit; the cursor moves only past what was taken.
  const capacity = MAX_EVENTS - (roundupDue ? 1 : 0);
  const lines: string[] = [];
  let next: EventCursor = cursor;
  let taken = 0;
  for (const run of pending) {
    const line = moonSleepSupplyAgentEventFromIntake(run);
    if (line && !lines.includes(line)) {
      if (lines.length >= capacity) break;
      lines.push(line);
    }
    taken += 1;
    next = laterCursor(next, { ms: runCompletedMs(run), ids: [asString(run.id)] });
  }
  const overflow = pending.slice(taken);
  // What is still open, and what completed but did not fit, is read by id next time.
  const pendingIntakeIds = [
    ...new Set([...open, ...overflow.map((run) => asString(run.id))]),
  ].slice(0, EVENTS_TRACKED_LIMIT);
  if (lines.length === 0 && !roundupDue) {
    return {
      ok: true,
      no_effect: true,
      events: 0,
      cursor_ms: next.ms,
      cursor_ids: next.ids,
      roundup_ms: roundupMs,
      pending_intake_ids: pendingIntakeIds,
    };
  }
  const events = [...(roundupDue ? [roundupLine(dueRoundup)] : []), ...lines];
  // The roundup's own time is in the batch's identity: two quiet days never share a key (Codex on #939).
  const batchKey = canonicalJsonSha256({
    from: cursor,
    to: next,
    roundup: roundupDue ? dueRoundup : null,
  }).slice(0, 24);
  const invoked = await invokeOrFindHolder(ctx, {
    job_id: turnJobId,
    trigger_source: EVENTS_TRIGGER,
    input: {
      mode: "events",
      events,
      event_cursor_ms: next.ms,
      event_cursor_ids: next.ids,
      ...(roundupDue ? { roundup_ms: dueRoundup } : {}),
    },
    max_attempts: 2,
    idempotency_key: `moonsleep:supply-agent-events:${batchKey}`,
  });
  return {
    ok: true,
    no_effect: true,
    events: events.length,
    overflow: overflow.length,
    turn_run_id: invoked.runId,
    ...(invoked.held ? { turn_admitted_earlier: true } : {}),
    cursor_ms: next.ms,
    cursor_ids: next.ids,
    roundup_ms: roundupDue ? dueRoundup : roundupMs,
    pending_intake_ids: pendingIntakeIds,
    sample: events.slice(0, 5),
  };
}
