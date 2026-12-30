import { describe, expect, it, vi } from "vitest";
import { MOONSLEEP_SUPPLY_INPUTS_PROFILE } from "./moonsleep-supply-inputs-contract.js";
import { readInputCursor } from "./operations-input-cursor.js";

describe("Supply input cursor", () => {
  function read(values: Record<string, unknown>) {
    const invoke = vi.fn().mockResolvedValue({ attachment: { values } });
    return readInputCursor(invoke, MOONSLEEP_SUPPLY_INPUTS_PROFILE, "actor", "intake");
  }

  describe.each(["cursor_json", "summary_json"])("saved %s", (field) => {
    it.each([
      ["malformed JSON", "{broken"],
      ["private malformed JSON", "{PRIVATE_not_found"],
      ["whitespace", "   "],
      ["JSON array", "[]"],
      ["JSON null", "null"],
      ["JSON number", "42"],
      ["JSON string", '"hi"'],
      ["JSON boolean", "false"],
      ["raw number", 123],
      ["raw boolean", false],
      ["raw array", []],
      ["raw object", { secret: "PRIVATE" }],
    ] as const)("rejects %s without exposing the value", async (_, value) => {
      await expect(read({ [field]: value })).rejects.toMatchObject({
        message: `Invalid ${field} in saved input cursor`,
      });
    });
  });

  it.each([
    ["missing", {}],
    ["null", { cursor_json: null, summary_json: null }],
    ["empty strings", { cursor_json: "", summary_json: "" }],
    ["empty objects", { cursor_json: "{}", summary_json: "{}" }],
  ] as const)("reads %s fields as empty objects", async (_, values) => {
    const row = await read(values);
    expect(row?.cursor).toEqual({});
    expect(row?.summary).toEqual({});
  });

  it("preserves both saved objects", async () => {
    const cursor = { intake_run_id: "original" };
    const summary = { counts: { accepted: 2 }, errors: [] };
    const row = await read({
      cursor_json: JSON.stringify(cursor),
      summary_json: JSON.stringify(summary),
    });
    expect(row).toMatchObject({ cursor, summary });
  });

  it("returns null for a missing attachment", async () => {
    const invoke = vi.fn().mockRejectedValue(new Error("object_not_found"));
    const row = await readInputCursor(invoke, MOONSLEEP_SUPPLY_INPUTS_PROFILE, "actor", "intake");
    expect(row).toBeNull();
  });
});
