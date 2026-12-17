import type { JobScriptContext } from "./runtime.js";
import { MOONSLEEP_SUPPLY_OPERATIONS_INSPECT_OPERATION_ID } from "./runtime.js";

/**
 * The Supply Chain agent's inputs when a message was sealed: what is down (the Alibaba capture, the
 * Gmail adapter) and the sentence the turn's prompts carry. 2026-09-22: Alibaba sat logged out for
 * fifteen hours while turns decided on a thread that could not grow.
 */
export type SupplyInputsHealth = { read: "ok" | "unavailable"; stalled: string[]; note: string };

/** One read is bounded on its own: a stalled runtime bridge never eats the caller's budget. */
export const MOONSLEEP_SUPPLY_INPUTS_READ_TIMEOUT_MS = 30_000;

const UNAVAILABLE: SupplyInputsHealth = { read: "unavailable", stalled: [], note: "" };

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function names(value: unknown): string[] {
  return (Array.isArray(value) ? value : []).map((name) => asString(name)).filter(Boolean);
}

/**
 * The inputs' health through the agent's own read (inspect focus=inputs), bounded. A failed or slow
 * read means the health is unknown, never a failed job.
 */
export async function readMoonSleepSupplyInputs(
  ctx: JobScriptContext,
  options: { timeoutMs?: number } = {},
): Promise<SupplyInputsHealth> {
  const timeoutMs = options.timeoutMs ?? MOONSLEEP_SUPPLY_INPUTS_READ_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`supply inputs read timed out after ${timeoutMs} ms`)),
      timeoutMs,
    );
  });
  try {
    const answer = asObject(
      await Promise.race([
        ctx.invoke<Record<string, unknown>>(MOONSLEEP_SUPPLY_OPERATIONS_INSPECT_OPERATION_ID, {
          focus: "inputs",
        }),
        deadline,
      ]),
    );
    if (asString(answer.status) !== "ok") {
      return UNAVAILABLE;
    }
    return { read: "ok", stalled: names(answer.inputs_stalled), note: asString(answer.note) };
  } catch (error) {
    ctx.log.warn(
      `supply inputs read failed; no input health this time: ${error instanceof Error ? error.message : String(error)}`,
    );
    return UNAVAILABLE;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/** The snapshot a sealed Situation carries, or null when it was sealed before Situations carried one. */
export function supplyInputsFromSituation(
  situation: Record<string, unknown>,
): SupplyInputsHealth | null {
  if (!Object.hasOwn(situation, "inputs")) {
    return null;
  }
  const inputs = asObject(situation.inputs);
  return {
    read: asString(inputs.read) === "ok" ? "ok" : "unavailable",
    stalled: names(inputs.stalled),
    note: asString(inputs.note),
  };
}

/** The prompt line when an input is down; empty when every input is current or the health is unknown. */
export function inputsLine(inputs?: SupplyInputsHealth | null): string {
  if (!inputs || inputs.stalled.length === 0) {
    return "";
  }
  return `Inputs right now: ${inputs.note || `${inputs.stalled.join(", ")} down`}. Messages sent after that on that input are not in the thread yet: never read their absence as silence or as no reply, and when the decision could depend on them, say so in summary.`;
}
