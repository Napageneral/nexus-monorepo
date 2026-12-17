import type { JobScriptContext, Row } from "./runtime.js";
import { vi } from "vitest";

// Fixture handlers cover a finite set of wire responses. Keep the cast at the
// mock boundary so production code still has to name every result shape.
export function mockInvoke<T extends (method: string, params: Row) => Promise<unknown>>(
  handler: T,
) {
  const mock = vi.fn(handler);
  return mock as typeof mock & JobScriptContext["invoke"];
}
