import type { JobScriptContext } from "./runtime.js";
import { isIdempotencyPayloadMismatch } from "./job-acceptance-contract.js";
const TURN_RUN_SCAN_LIMIT = 25;
/** Completed agent-turn runs are ~30 an hour; this covers over an hour of them. Each row carries its
 * input (the prompt), so the scan runs every other poll. */
const COMPLETED_TURN_SCAN_LIMIT = 60;
const COMPLETED_TURN_SCAN_EVERY_POLLS = 2;
// Where a turn admitted by an earlier attempt of this run can be: still waiting, running, or done.
const EXISTING_TURN_SCAN_STATUSES = ["running", "queued", "completed"] as const;
// A turn run that will still answer: leased to a worker or waiting for one.
const LIVE_TURN_SCAN_STATUSES = ["running", "queued"] as const;
const AGENT_TURN_JOB_NAME = "internal.agent-turn.execute";
const JOBS_LIST_LIMIT = 1000;
const TERMINAL_FAILURE_STATUSES = new Set(["failed", "quarantined", "dead", "cancelled"]);
/**
 * The turn's own worker run is found by scanning the newest runs per terminal status: the runs list
 * has no job-name filter, and an unfiltered scan of the newest 25 runs missed a failed turn on
 * 2026-09-05 06:18Z because commerce jobs create more than 25 runs in three minutes.
 */
const TURN_RUN_FAILURE_SCAN_STATUSES = [...TERMINAL_FAILURE_STATUSES];
/**
 * A turn that died with its worker (lease lost or expired, worker stopped mid-turn) is sent again
 * once under a fresh idempotency key; every other failure ends the run at once.
 */
const MAX_TURN_RESENDS = 1;
const WORKER_LOSS_FAILURE_PATTERN =
  /lease_(?:expired|lost)|runtime_stopping|worker (?:stopped|exited|died)/i;

export function isSessionTurnWorkerLoss(failure: string): boolean {
  return WORKER_LOSS_FAILURE_PATTERN.test(failure);
}
const TURN_TIMEOUT_MS = 300_000;
const REPLY_POLL_INTERVAL_MS = 3_000;
const REPLY_HISTORY_LIMIT = 40;
// Every runtime call the job makes is bounded. The worker's own call timeout is the job budget plus a
// minute, which is past the lease: a hung call would end the run as lease_expired with its turn
// already answered and nothing re-running it (2026-09-18, six inbounds). A bounded call throws a
// retryable error instead, and the next attempt re-attaches to the same turn.
const POLL_CALL_TIMEOUT_MS = 45_000;
const WRITE_CALL_TIMEOUT_MS = 90_000;

/** ctx.invoke with a deadline: past it, a retryable error names the method. */
function boundedInvoke(ctx: JobScriptContext, timeoutMs: number) {
  return async <T = unknown>(method: string, params: Record<string, unknown>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          Object.assign(
            new Error(`supply runtime call ${method} timed out after ${timeoutMs} ms`),
            { retryable: true },
          ),
        );
      }, timeoutMs);
    });
    try {
      return (await Promise.race([ctx.invoke<T>(method, params), deadline])) as T;
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  };
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

type SessionHistoryMessage = Record<string, unknown> & {
  role?: unknown;
  content?: unknown;
  text?: unknown;
  turn_id?: unknown;
  request_id?: unknown;
};

function messageText(message: SessionHistoryMessage): string {
  if (typeof message.content === "string") {
    return message.content.trim();
  }
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) => {
        const object = asObject(part);
        return typeof object.text === "string" ? object.text : "";
      })
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  return asString(message.text);
}

function messageTurnId(message: SessionHistoryMessage): string {
  return (
    asString(asObject(message.__nexus).turn_id) ||
    asString(message.turn_id) ||
    asString(message.request_id)
  );
}

/**
 * The assistant reply of the turn this job sent. Turns of many messages interleave in the one
 * operating session and turn ids are minted by the executor, so the binding is exact: the user
 * message carrying this run's marker ("Run <job run id>") names the turn, and the assistant
 * message on that turn is the reply. Falls back to a new assistant turn only when the executor
 * bound it to the request id directly.
 */
export function findSessionTurnReply(
  messages: readonly unknown[],
  params: { requestId: string; knownTurnIds: ReadonlySet<string> },
): { text: string; turnId: string; message: SessionHistoryMessage } | null {
  const rows = messages.map((message) => asObject(message) as SessionHistoryMessage);
  const marker = `Run ${params.requestId}.`;
  const ownTurnIds = new Set(
    rows
      .filter(
        (message) => asString(message.role) === "user" && messageText(message).includes(marker),
      )
      .map((message) => messageTurnId(message))
      .filter((turnId) => turnId !== ""),
  );
  const candidates = rows
    .filter((message) => asString(message.role) === "assistant")
    .map((message) => ({ message, turnId: messageTurnId(message) }))
    .filter(({ turnId }) => turnId === params.requestId || ownTurnIds.has(turnId));
  const bound = candidates.at(-1);
  if (!bound) {
    return null;
  }
  const text = messageText(bound.message);
  return text ? { text, turnId: bound.turnId, message: bound.message } : null;
}

/**
 * The reply read straight from the completed turn run's output. A turn runs as its own agent-turn Job
 * Run whose input carries our request id; that run's output carries the turn id and every message of
 * the turn, and the assistant's last text part is the reply. This never depends on the session
 * history window: on a busy session later turns push the run marker out of the window and the reply,
 * though present, cannot be bound (2026-09-18: investigations polling for 47 minutes with their turn
 * long completed).
 */
export function findSessionTurnReplyInRunOutput(
  output: unknown,
): { text: string; turnId: string; message: SessionHistoryMessage } | null {
  const run = asObject(output);
  const messages = Array.isArray(run.messages) ? run.messages : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = asObject(messages[index]) as SessionHistoryMessage;
    if (asString(message.role) !== "assistant") {
      continue;
    }
    const text = messageText(message);
    if (text) {
      return { text, turnId: asString(run.turn_id) || messageTurnId(message), message };
    }
  }
  return null;
}

/** The completed agent-turn Job Run whose input carries this request id, or null. */
export function findSessionTurnRun(
  runs: readonly unknown[],
  params: {
    requestId?: string;
    /** Match a run whose request id contains this text (an investigation's child dispatches). */
    requestIdContains?: string;
    statuses?: readonly string[];
  },
): { id: string; status: string; sessionId: string | null; requestId: string } | null {
  const statuses = params.statuses ?? ["completed"];
  if (!params.requestId && !params.requestIdContains) {
    return null;
  }
  for (const entry of runs) {
    const run = asObject(entry);
    const status = asString(run.status);
    if (!statuses.includes(status)) {
      continue;
    }
    let input: unknown = run.input ?? run.input_json;
    if (typeof input === "string") {
      try {
        input = JSON.parse(input);
      } catch {
        input = null;
      }
    }
    const inputObject = asObject(input);
    const requestId = asString(inputObject.request_id);
    if (params.requestId && requestId !== params.requestId) {
      continue;
    }
    if (params.requestIdContains && !requestId.includes(params.requestIdContains)) {
      continue;
    }
    const id = asString(run.id);
    if (id) {
      return { id, status, sessionId: asString(inputObject.session_id) || null, requestId };
    }
  }
  return null;
}

/**
 * When the runtime hands turns to workers, the turn runs as its own Job Run whose input carries the
 * request id; a failure there never reaches the Request's run probe. Returns the failure text of
 * such a run, or null while nothing has failed.
 */
export function findSessionTurnRunFailure(
  runs: readonly unknown[],
  params: { requestId: string; ownRunId: string },
): string | null {
  for (const entry of runs) {
    const run = asObject(entry);
    if (asString(run.id) === params.ownRunId) {
      continue;
    }
    const status = asString(run.status);
    if (!TERMINAL_FAILURE_STATUSES.has(status)) {
      continue;
    }
    let input: unknown = run.input ?? run.input_json;
    if (typeof input === "string") {
      try {
        input = JSON.parse(input);
      } catch {
        continue;
      }
    }
    if (asString(asObject(input).request_id) !== params.requestId) {
      continue;
    }
    return `${status}: ${asString(run.error) || "no error recorded"}`;
  }
  return null;
}

async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const fail = () =>
      reject(signal.reason instanceof Error ? signal.reason : new Error("job_attempt_interrupted"));
    if (signal.aborted) {
      fail();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      fail();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Supply day, manager and child sessions send under the
 * run's idempotency key, poll the transcript for the reply bound to the run marker, fail fast on an
 * executor error or a failed worker run, and re-send once when the turn died with its worker.
 */
export async function runMoonSleepMainSessionTurn(
  ctx: JobScriptContext,
  params: {
    sessionId: string;
    prompt: string;
    workflow: string;
    runContext: Record<string, unknown>;
    /**
     * The key the turn is sent under and the marker (`Run <key>.`) its reply is bound through;
     * the job run id by default. A job that takes two turns in one run (the supply child and
     * manager turns) gives each its own key, since one key names one turn.
     */
    turnKey?: string;
    replyWaitMs: number;
    deps?: {
      wait?: (ms: number, signal: AbortSignal) => Promise<void>;
      now?: () => number;
    };
  },
): Promise<{
  reply: NonNullable<ReturnType<typeof findSessionTurnReply>>;
  requestId: string;
  polls: number;
  resends: number;
  /** The session the reply was read from: the newest generation, or the one a retried attempt's turn lives in. */
  sessionId: string;
}> {
  const { prompt } = params;
  // A retried attempt selects the newest session generation again; when attempt 1's reply crossed the
  // rollover threshold the turn keyed by this run lives one generation back. The send answers such a
  // key with idempotency_key_payload_mismatch (same key, other session), and the turn is then found
  // in the previous generation, which the rest of the wait reads.
  let sessionId = params.sessionId;
  const deps = params.deps ?? {};
  const pollInvoke = boundedInvoke(ctx, POLL_CALL_TIMEOUT_MS);
  const readHistory = async () => {
    const history = await pollInvoke<{ messages?: unknown[] }>("agents.sessions.history", {
      session_id: sessionId,
      limit: REPLY_HISTORY_LIMIT,
      include_tools: false,
    });
    return Array.isArray(history.messages) ? history.messages : [];
  };
  const knownTurnIds = new Set<string>();
  // The job run id keys the turn (a retried attempt re-attaches to the same turn) and is the marker
  // the reply is bound through; a re-sent turn carries the same marker under a suffixed key.
  const sendTo = (targetSessionId: string, idempotencyKey: string) =>
    boundedInvoke(ctx, WRITE_CALL_TIMEOUT_MS)<{
      status?: unknown;
      request_id?: unknown;
    }>("agents.sessions.send", {
      sessionId: targetSessionId,
      message: prompt,
      deliver: false,
      thinking: "high",
      lane: "workflow",
      ensureBootstrapFiles: false,
      timeout_ms: TURN_TIMEOUT_MS,
      idempotency_key: idempotencyKey,
      runContext: {
        workflow: params.workflow,
        ...params.runContext,
        job_run_id: ctx.run.id,
      },
    });
  const sendTurn = async (idempotencyKey: string) => {
    let sent: { status?: unknown; request_id?: unknown };
    try {
      sent = await sendTo(sessionId, idempotencyKey);
    } catch (error) {
      if (!isIdempotencyPayloadMismatch(error)) {
        throw error;
      }
      // The key is taken and the payload differs: the turn was admitted by an earlier attempt
      // whose prepared input (the session projection and method catalog at that moment) no
      // longer matches, typically across a runtime roll (2026-09-18: four investigations
      // quarantined this way while their turns went on to answer). The turn run keyed by this
      // request is the proof; when it exists, this attempt waits on it instead of failing.
      const existing = await findTurnRun(idempotencyKey, EXISTING_TURN_SCAN_STATUSES);
      if (!existing) {
        throw error;
      }
      if (existing.sessionId && existing.sessionId !== sessionId) {
        sessionId = existing.sessionId;
      }
      ctx.log.warn(
        `supply turn ${idempotencyKey} was admitted by an earlier attempt (run ${existing.id}, ${existing.status}); waiting on it`,
      );
      return idempotencyKey;
    }
    return asString(sent.request_id) || idempotencyKey;
  };
  // The agent-turn job definition, resolved once per attempt: completed turn runs are listed under
  // it (a few dozen an hour) instead of across every job's completions.
  let agentTurnDefinitionId: string | null | undefined;
  const resolveAgentTurnDefinitionId = async (): Promise<string | null> => {
    if (agentTurnDefinitionId !== undefined) {
      return agentTurnDefinitionId;
    }
    // The default page holds 76 of ~150 definitions and the agent-turn job is not in it (2026-09-18:
    // the binding never fired and every reply came from the history-window fallback).
    const listed = await pollInvoke<{ jobs?: unknown[] }>("jobs.list", { limit: JOBS_LIST_LIMIT });
    const match = (Array.isArray(listed.jobs) ? listed.jobs : [])
      .map((job) => asObject(job))
      .find((job) => asString(job.name) === AGENT_TURN_JOB_NAME);
    agentTurnDefinitionId = match ? asString(match.id) || null : null;
    return agentTurnDefinitionId;
  };
  const findTurnRun = async (turnRequestId: string, statuses: readonly string[]) => {
    const definitionId = await resolveAgentTurnDefinitionId();
    if (!definitionId) {
      return null;
    }
    for (const status of statuses) {
      const page = await pollInvoke<{ runs?: unknown[] }>("jobs.runs.list", {
        job_definition_id: definitionId,
        status,
        limit: COMPLETED_TURN_SCAN_LIMIT,
      });
      const found = findSessionTurnRun(Array.isArray(page.runs) ? page.runs : [], {
        requestId: turnRequestId,
        statuses: [status],
      });
      if (found) {
        return found;
      }
    }
    return null;
  };
  const findCompletedTurnRun = (turnRequestId: string) => findTurnRun(turnRequestId, ["completed"]);
  const scanTurnRunFailure = async (turnRequestId: string) => {
    const scans = await Promise.all(
      TURN_RUN_FAILURE_SCAN_STATUSES.map((status) =>
        pollInvoke<{ runs?: unknown[] }>("jobs.runs.list", {
          status,
          limit: TURN_RUN_SCAN_LIMIT,
        }),
      ),
    );
    return findSessionTurnRunFailure(
      scans.flatMap((page) => (Array.isArray(page.runs) ? page.runs : [])),
      { requestId: turnRequestId, ownRunId: ctx.run.id },
    );
  };
  const markerRunId = params.turnKey ?? ctx.run.id;
  let requestId = await sendTurn(markerRunId);
  let resends = 0;
  const now = deps.now ?? Date.now;
  const wait = deps.wait ?? sleep;
  const replyWaitMs = params.replyWaitMs;
  const deadline = now() + replyWaitMs;
  let reply: ReturnType<typeof findSessionTurnReply> = null;
  let polls = 0;
  while (!reply) {
    polls += 1;
    reply = findSessionTurnReply(await readHistory(), {
      requestId: markerRunId,
      knownTurnIds,
    });
    if (reply) {
      break;
    }
    // A turn the executor already failed is reported now instead of at the deadline. The probe
    // reads the request, which a worker roll marks errored ("cli run cancelled") even though the
    // turn's job run was released for retry and answers minutes later (2026-09-18: attempt 2 of
    // an investigation threw here and was quarantined while its turn completed). The durable
    // truth is the turn run: while it is queued or running the wait goes on.
    const probe = await pollInvoke<{ status?: unknown; error?: unknown }>("agents.wait", {
      runId: requestId,
      timeoutMs: 0,
    });
    if (asString(probe.status) === "error") {
      const liveTurnRun = await findTurnRun(requestId, LIVE_TURN_SCAN_STATUSES);
      if (!liveTurnRun) {
        throw new Error(
          `supply turn ${requestId} failed: ${asString(probe.error) || "unknown error"}`,
        );
      }
      ctx.log.warn(
        `supply turn ${requestId} request reads errored (${asString(probe.error) || "unknown error"}) but its run ${liveTurnRun.id} is ${liveTurnRun.status}; waiting on the run`,
      );
    }
    const completedTurnRun =
      polls % COMPLETED_TURN_SCAN_EVERY_POLLS === 0 ? await findCompletedTurnRun(requestId) : null;
    if (completedTurnRun) {
      // The turn is done: read its reply from the turn run itself rather than the history window.
      const done = await pollInvoke<{ run?: { output_json?: unknown; output?: unknown } }>(
        "jobs.runs.get",
        { id: completedTurnRun.id },
      );
      const rawOutput = done.run?.output ?? done.run?.output_json;
      let output: unknown = rawOutput;
      if (typeof rawOutput === "string") {
        try {
          output = JSON.parse(rawOutput);
        } catch {
          output = null;
        }
      }
      reply = findSessionTurnReplyInRunOutput(output);
      if (reply) {
        break;
      }
    }
    const workerFailure = await scanTurnRunFailure(requestId);
    if (workerFailure) {
      if (isSessionTurnWorkerLoss(workerFailure) && resends < MAX_TURN_RESENDS) {
        // The worker holding the turn was stopped (2026-09-05: three peer worker restarts in one
        // night, each one killing a turn). Send the same turn again under a fresh key; the old run
        // stays terminal and is ignored from here on because the scan follows the new request id.
        resends += 1;
        requestId = await sendTurn(`${markerRunId}:resend${resends}`);
        await wait(REPLY_POLL_INTERVAL_MS, ctx.abortSignal);
        continue;
      }
      throw new Error(`supply turn ${requestId} failed in its worker run: ${workerFailure}`);
    }
    if (now() >= deadline) {
      throw new Error(`supply turn ${requestId} produced no reply within ${replyWaitMs} ms`);
    }
    await wait(REPLY_POLL_INTERVAL_MS, ctx.abortSignal);
  }
  return { reply, requestId, polls, resends, sessionId };
}
