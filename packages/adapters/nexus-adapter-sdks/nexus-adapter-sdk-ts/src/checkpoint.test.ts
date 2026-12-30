import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import {
  AdapterCheckpointLineSchema,
  emitAdapterCheckpoint,
  hasManagedCheckpoints,
  readAdapterCheckpoint,
  withAdapterCheckpoint,
} from "./checkpoint.js";

describe("adapter checkpoints", () => {
  it("reads managed checkpoints from the runtime context and treats absence as a cold start", () => {
    const legacy = { platform: "gmail", connection_id: "a", config: {} };
    expect(hasManagedCheckpoints(legacy)).toBe(false);
    expect(readAdapterCheckpoint(legacy, "monitor", "history")).toBeUndefined();
    const managed = { ...legacy, checkpoints: { "monitor/history": { history_id: "3332306" } } };
    expect(hasManagedCheckpoints(managed)).toBe(true);
    expect(readAdapterCheckpoint(managed, "monitor", "history")).toEqual({ history_id: "3332306" });
    expect(readAdapterCheckpoint(managed, "monitor", "other")).toBeUndefined();
    expect(hasManagedCheckpoints({ ...legacy, checkpoints: {} })).toBe(true);
  });

  const sparse: string[] = [];
  sparse[1] = "x";
  const cycle: unknown[] = [];
  cycle.push(cycle);
  class Cursor {
    position = 1;
  }

  it.each<[string, unknown]>([
    ["undefined", undefined],
    ["nested undefined", { cursor: undefined }],
    ["NaN", NaN],
    ["nested NaN", [NaN]],
    ["infinity", Infinity],
    ["nested infinity", { cursor: Infinity }],
    ["negative infinity", -Infinity],
    ["nested negative infinity", [-Infinity]],
    ["sparse array", sparse],
    ["bigint", { cursor: 1n }],
    ["function", [() => 1]],
    ["symbol", { cursor: Symbol("cursor") }],
    ["symbol key", { [Symbol("cursor")]: 1 }],
    ["date", new Date(0)],
    ["regexp", /cursor/],
    ["map", new Map()],
    ["set", new Set()],
    ["class instance", new Cursor()],
    ["custom prototype", { cursor: Object.create({ position: 1 }) }],
    ["toJSON method", { toJSON: () => 1 }],
    ["extra array property", Object.assign(["x"], { cursor: 1 })],
    ["own __proto__ key", { ["__proto__"]: 1 }],
    ["non-enumerable key", Object.defineProperty({}, "cursor", { value: 1 })],
    ["cycle", cycle],
  ])("rejects %s before writing or attaching a checkpoint", (_, value) => {
    const stdout = new PassThrough();
    const checkpoint = { scope: "monitor", key: "history", value };
    expect(() => emitAdapterCheckpoint(checkpoint, stdout as unknown as NodeJS.WriteStream)).toThrow(ZodError);
    expect(stdout.readableLength).toBe(0);

    const result = { ok: true };
    expect(() => withAdapterCheckpoint(result, checkpoint)).toThrow(ZodError);
    expect(result).not.toHaveProperty("checkpoint");
  });

  const cursor = { next: "x" };
  it.each([
    { value: null },
    { value: false },
    { value: true },
    { value: 0 },
    { value: -0 },
    { value: 1.25 },
    { value: "" },
    { value: [cursor, cursor] },
    { value: { cursor: [null, false, 0, "", cursor] } },
  ])("preserves $value and the expected version on both paths", ({ value }) => {
    const stdout = new PassThrough();
    const checkpoint = { scope: "monitor", key: "history", value, expected_version: 3 };
    emitAdapterCheckpoint(checkpoint, stdout as unknown as NodeJS.WriteStream);
    // JSON represents both signed zeros as 0.
    const wireValue = value === 0 ? 0 : value;
    expect(JSON.parse(stdout.read().toString())).toStrictEqual({ nex: "checkpoint", ...checkpoint, value: wireValue });
    expect(withAdapterCheckpoint({ ok: true }, checkpoint)).toStrictEqual({ ok: true, checkpoint: [checkpoint] });
  });

  it("validates the scope, line discriminator and expected version", () => {
    const stdout = new PassThrough();
    const checkpoint = { scope: "monitor", key: "history", value: 1 };
    expect(() =>
      emitAdapterCheckpoint({ ...checkpoint, scope: "Monitor" }, stdout as unknown as NodeJS.WriteStream),
    ).toThrow(ZodError);
    expect(AdapterCheckpointLineSchema.safeParse({ nex: "record", ...checkpoint }).success).toBe(false);
    expect(() => withAdapterCheckpoint({}, { ...checkpoint, expected_version: -1 })).toThrow(ZodError);
  });

  it("returns the original result when there is no checkpoint", () => {
    const result = { ok: true };
    expect(withAdapterCheckpoint(result)).toBe(result);
  });
});
