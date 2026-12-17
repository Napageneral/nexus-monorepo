import { sessions } from "./runtime.js";
import type { JobScriptContext } from "./runtime.js";
import { MOONSLEEP_CUSTOMER_OPERATIONS_INSPECT_OPERATION_ID } from "./runtime.js";
import {
  INTERNAL_MOONSLEEP_CUSTOMER_DAILY_REVIEW_JOB_NAME,
  INTERNAL_MOONSLEEP_CUSTOMER_DAILY_REVIEW_SCRIPT_PATH,
} from "./moonsleep-customer-daily-review-contract.js";
import { INTERNAL_MOONSLEEP_CUSTOMER_INVESTIGATION_JOB_NAME } from "./moonsleep-customer-investigation-contract.js";
import {
  ensureMoonSleepCustomerAgentSession,
  MOONSLEEP_CUSTOMER_OPERATIONS_INSPECT_TOOL_NAME,
  parseBriefRevisionProposal,
  runMoonSleepMainSessionTurn,
} from "./moonsleep-customer-investigation.js";

/**
 * The daily pattern turn: one turn in the main operating session over every proposal of the last
 * window, so the one agent sees across customers what per-inbound turns cannot (the fifth Sky
 * Blue swap of the day, a facility promise repeated ten times, a policy the brief lacks). It
 * proposes brief revisions and names patterns; it never acts. Its output is a proposal in the
 * same inbox, approved through the same vectors.
 */
export {
  INTERNAL_MOONSLEEP_CUSTOMER_DAILY_REVIEW_JOB_NAME,
  INTERNAL_MOONSLEEP_CUSTOMER_DAILY_REVIEW_SCRIPT_PATH,
};
export const MOONSLEEP_CUSTOMER_DAILY_REVIEW_PROMPT_VERSION = "moonsleep_customer_daily_review_v1";
const DEFAULT_LOOKBACK_HOURS = 24;
const MAX_PROPOSALS_IN_DIGEST = 80;
const DIGEST_FIELD_CHARS = 140;

type DigestRow = {
  run_id: string;
  completed_at: string | null;
  customer_entity_id: string | null;
  triage: string;
  customer_need: string;
  orders: string[];
  approval_kinds: string[];
  first_operation: string | null;
};

function asObject(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}
function clip(value: unknown, max = DIGEST_FIELD_CHARS): string {
  const text = asString(value).replaceAll(/\s+/gu, " ").trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
function parseJson(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      return asObject(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return asObject(value);
}

export function digestInvestigationRun(row: Record<string, unknown>): DigestRow | null {
  const output = parseJson(row.output_json ?? row.output);
  const input = parseJson(row.input_json ?? row.input);
  const envelope = asObject(asObject(output.proposal).envelope);
  if (!asString(envelope.triage)) {
    return null;
  }
  const blob = JSON.stringify(envelope);
  const orders = [...new Set(blob.match(/#\d{4,5}/gu) ?? [])].slice(0, 6);
  const items = Array.isArray(envelope.approval_items) ? envelope.approval_items : [];
  const operations = Array.isArray(envelope.proposed_operations)
    ? envelope.proposed_operations
    : [];
  const first = operations[0];
  return {
    run_id: asString(row.id),
    completed_at: asString(row.completed_at) || null,
    customer_entity_id: asString(input.customer_entity_id) || null,
    triage: clip(envelope.triage),
    customer_need: clip(envelope.customer_need),
    orders,
    approval_kinds: items
      .map((item) => asString(asObject(item).vector ?? asObject(item).kind))
      .filter(Boolean),
    first_operation: first
      ? clip(typeof first === "string" ? first : asObject(first).action, 120) || null
      : null,
  };
}

export function buildMoonSleepDailyReviewPrompt(input: {
  run_id: string;
  since: string;
  until: string;
  brief_revision: string | null;
  proposals: DigestRow[];
  pending_count: number;
}): string {
  const lines = input.proposals.map(
    (p, index) =>
      `${index + 1}. ${p.completed_at ?? "?"} run ${p.run_id.slice(0, 16)} customer ${p.customer_entity_id ?? "?"} ${p.orders.join(" ") || "(no order)"} | ${p.triage} | need: ${p.customer_need}${p.first_operation ? ` | op: ${p.first_operation}` : ""} | items: ${p.approval_kinds.join(",") || "none"}`,
  );
  return [
    `MoonSleep customer operations, daily pattern review, no effect, ${MOONSLEEP_CUSTOMER_DAILY_REVIEW_PROMPT_VERSION}. Run ${input.run_id}.`,
    `Window ${input.since} to ${input.until}: ${input.proposals.length} completed proposals (${input.pending_count} pending review in total). Brief ${input.brief_revision ?? "unavailable"}: read it first with the nex MCP tool ${MOONSLEEP_CUSTOMER_OPERATIONS_INSPECT_TOOL_NAME} (capability ${MOONSLEEP_CUSTOMER_OPERATIONS_INSPECT_OPERATION_ID}, focus=brief) if you have not read this revision; read focus=thread or focus=order for a specific run only when a pattern turns on it.`,
    "This is the view across customers that single turns cannot see. Look for: the same ask repeated (a colour, a facility, a promise), contradictions between what customers were told and what the evidence shows, policy gaps the brief does not cover, wording that keeps needing correction, and anything Tyler or Casey said in threads that should change the brief.",
    "Proposals:",
    ...lines,
    "Reply with one fenced json block, keys: patterns[{pattern, count, run_ids[], what_it_means, proposed_handling}], contradictions[], brief_gaps[], brief_revision_proposal{text,reason} (the full revised brief text when a change is warranted, else null), follow_up, evidence_references[]. Propose, never act; cite run ids and references.",
  ].join("\n");
}

/** The review reply: one fenced json block whose contract is patterns[] plus the optional brief revision. */
export function parseMoonSleepDailyReviewEnvelope(text: string): {
  envelope: Record<string, unknown> | null;
  error: string | null;
} {
  const fences = Array.from(text.matchAll(/```(?:json)?\s*\n([\s\S]*?)\n```/gu));
  const candidate = fences.at(-1)?.[1] ?? text.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch (error) {
    return { envelope: null, error: `daily review reply is not JSON: ${String(error)}` };
  }
  const envelope = asObject(parsed);
  if (!Array.isArray(envelope.patterns)) {
    return { envelope: null, error: "daily review reply lacks patterns[]" };
  }
  return { envelope, error: null };
}

type ReviewConfig = {
  agent_entity_id: string;
  workspace_id: string;
  role_config_id: string;
  model_config_id: string;
};

function parseConfig(config: Record<string, unknown>): ReviewConfig {
  const out = {
    agent_entity_id: asString(config.agent_entity_id),
    workspace_id: asString(config.workspace_id),
    role_config_id: asString(config.role_config_id),
    model_config_id: asString(config.model_config_id),
  };
  for (const [key, value] of Object.entries(out)) {
    if (!value) {
      throw new Error(`daily review job config lacks ${key}`);
    }
  }
  return out;
}

export async function executeMoonSleepCustomerDailyReview(
  ctx: JobScriptContext,
  deps: {
    wait?: (ms: number, signal: AbortSignal) => Promise<void>;
    now?: () => number;
  } = {},
): Promise<Record<string, unknown>> {
  const config = parseConfig(asObject(ctx.job.config));
  const input = asObject(ctx.input);
  const lookbackHours =
    Number(input.lookback_hours) > 0 ? Number(input.lookback_hours) : DEFAULT_LOOKBACK_HOURS;
  const until = ctx.now;
  const since = new Date(until.getTime() - lookbackHours * 3_600_000);
  const store = sessions(ctx.invoke);
  const definitions = (
    await ctx.invoke<{ jobs: unknown[] }>("jobs.list", { limit: 500 })
  ).jobs.filter(
    (definition) =>
      asString(asObject(definition).name) === INTERNAL_MOONSLEEP_CUSTOMER_INVESTIGATION_JOB_NAME,
  );
  const proposals: DigestRow[] = [];
  for (const definition of definitions) {
    const { runs: rows } = await ctx.invoke<{ runs: unknown[] }>("jobs.runs.list", {
      job_definition_id: asString(asObject(definition).id),
      status: "completed",
      limit: 400,
    });
    for (const row of rows) {
      const record = asObject(row);
      const completedAt = asString(record.completed_at);
      if (!completedAt || completedAt < since.toISOString() || completedAt > until.toISOString()) {
        continue;
      }
      const digest = digestInvestigationRun(record);
      if (digest) {
        proposals.push(digest);
      }
    }
  }
  proposals.sort((a, b) => (a.completed_at ?? "").localeCompare(b.completed_at ?? ""));
  const inbox = await ctx.invoke<{ pending_count?: unknown }>(
    "moonsleep.customer_operations.inbox.list",
    { limit: 1 },
  );
  const brief = await ctx.invoke<{ status?: unknown; revision?: unknown }>(
    MOONSLEEP_CUSTOMER_OPERATIONS_INSPECT_OPERATION_ID,
    { focus: "brief", customer_entity_id: config.agent_entity_id },
  );
  const briefRevision = asString(brief.status) === "ok" ? asString(brief.revision) || null : null;
  if (proposals.length === 0) {
    return {
      ok: true,
      no_effect: true,
      window: { since: since.toISOString(), until: until.toISOString() },
      proposals_reviewed: 0,
      skipped: "no completed proposals in the window",
      brief_revision: briefRevision,
    };
  }
  const digest = proposals.slice(-MAX_PROPOSALS_IN_DIGEST);
  const sessionId = await ensureMoonSleepCustomerAgentSession({
    store,
    customerEntityId: config.agent_entity_id,
    agentEntityId: config.agent_entity_id,
    workspaceId: config.workspace_id,
    roleConfigId: config.role_config_id,
    modelConfigId: config.model_config_id,
    nowMs: ctx.now.getTime(),
  });
  const prompt = buildMoonSleepDailyReviewPrompt({
    run_id: ctx.run.id,
    since: since.toISOString(),
    until: until.toISOString(),
    brief_revision: briefRevision,
    proposals: digest,
    pending_count: Number(inbox.pending_count ?? 0),
  });
  const turn = await runMoonSleepMainSessionTurn(ctx, {
    sessionId,
    prompt,
    workflow: "moonsleep_customer_daily_review_v1",
    runContext: {
      no_effect: true,
      review_window_since: since.toISOString(),
      review_window_until: until.toISOString(),
      proposals_reviewed: digest.length,
    },
    deps,
  });
  const parsed = parseMoonSleepDailyReviewEnvelope(turn.reply.text);
  const envelope = parsed.envelope;
  const briefRevisionProposal = parseBriefRevisionProposal(envelope?.brief_revision_proposal);
  const patterns = Array.isArray(envelope?.patterns) ? envelope.patterns : [];
  return {
    ok: true,
    no_effect: true,
    effects_allowed: false,
    window: { since: since.toISOString(), until: until.toISOString() },
    proposals_reviewed: digest.length,
    reviewed_run_ids: digest.map((p) => p.run_id),
    customer_agent_session_id: sessionId,
    agent_turn_request_id: turn.requestId,
    agent_turn_ids: [turn.reply.turnId],
    prompt_version: MOONSLEEP_CUSTOMER_DAILY_REVIEW_PROMPT_VERSION,
    prompt_bytes: Buffer.byteLength(prompt, "utf8"),
    reply_polls: turn.polls,
    turn_resends: turn.resends,
    brief_revision: briefRevision,
    proposal: {
      status: "pending_review",
      review_type: "daily_review",
      envelope,
      envelope_parse_error: parsed.error,
      narrative: turn.reply.text,
      patterns_count: patterns.length,
      brief_revision_proposal: briefRevisionProposal,
      approval_items: [
        ...(briefRevisionProposal
          ? [
              {
                vector: "brief_revision",
                summary:
                  briefRevisionProposal.reason ||
                  "revise the operating brief from the daily review",
              },
            ]
          : []),
        ...(patterns.length > 0
          ? [
              {
                vector: "semantic",
                summary: `${patterns.length} pattern(s) named across ${digest.length} proposals`,
              },
            ]
          : []),
      ],
      evidence_references: Array.isArray(envelope?.evidence_references)
        ? envelope.evidence_references
        : [],
    },
  };
}
