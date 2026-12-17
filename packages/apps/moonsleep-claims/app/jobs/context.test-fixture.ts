import type { JobScriptContext } from "./context.js";

// A fixture answers only the calls expected in its scenario.
type Reply = (method: string, params: Record<string, unknown>) => Promise<unknown>;
export type Overrides = Partial<Omit<JobScriptContext, "invoke">> & { invoke?: Reply };

export function mockInvoke(reply: Reply): JobScriptContext["invoke"] {
  return async <T>(method: string, params: Record<string, unknown>) =>
    (await reply(method, params)) as T;
}
