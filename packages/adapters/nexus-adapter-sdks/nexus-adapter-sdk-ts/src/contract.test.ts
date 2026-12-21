import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Ajv2020 } from "ajv/dist/2020.js";
import {
  AdapterConnectionIdentitySchema,
  AdapterServeInputFrameSchema,
  AdapterServeOutputFrameSchema,
  AdapterHealthSchema,
  AdapterInfoSchema,
  AdapterInboundRecordSchema,
} from "./protocol.js";
import { AdapterCheckpointLineSchema } from "./checkpoint.js";
import { readAdapterRuntimeContextFile } from "./runtime-context.js";

function contractDir(): string {
  const env = process.env.NEXUS_ADAPTER_PROTOCOL_CONTRACT_DIR;
  if (env && env.trim()) {
    return path.resolve(env);
  }
  return path.resolve(process.cwd(), "../../../../nex/docs/specs/adapters/contract");
}

function loadJSON(filePath: string): unknown {
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
}

function loadJSONL(filePath: string): unknown[] {
  const raw = fs.readFileSync(filePath, "utf8");
  return raw
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as unknown);
}

describe("adapter protocol contract (active Nex docs)", () => {
  it("fixtures validate against adapter-protocol.schema.json and are accepted by TS SDK schemas", () => {
    const dir = contractDir();
    const schemaPath = path.join(dir, "adapter-protocol.schema.json");
    const schema = loadJSON(schemaPath) as Record<string, unknown>;

    const ajv = new Ajv2020({ allErrors: true, strict: true });
    ajv.addSchema(schema);

    const id = String(schema["$id"] ?? "");
    expect(id).toMatch(/^https?:\/\//u);

    const get = (ref: string) => {
      const v = ajv.getSchema(`${id}#/$defs/${ref}`);
      if (!v) {
        throw new Error(`missing schema ref: ${ref}`);
      }
      return v;
    };

    const fixturesDir = path.join(dir, "fixtures");

    const adapterInfo = loadJSON(path.join(fixturesDir, "adapter_info.json"));
    expect(get("AdapterInfo")(adapterInfo)).toBe(true);
    AdapterInfoSchema.parse(adapterInfo);

    const inboundRecord = loadJSON(path.join(fixturesDir, "inbound_record.json"));
    expect(get("AdapterInboundRecord")(inboundRecord)).toBe(true);
    const parsedInboundRecord = AdapterInboundRecordSchema.parse(inboundRecord);
    expect(get("AdapterCompleteProviderSnapshot")(parsedInboundRecord.payload.payload)).toBe(true);

    const health = loadJSON(path.join(fixturesDir, "adapter_health.json"));
    expect(get("AdapterHealth")(health)).toBe(true);
    AdapterHealthSchema.parse(health);

    const account = loadJSON(path.join(fixturesDir, "adapter_connection_identity.json"));
    expect(get("AdapterConnectionIdentity")(account)).toBe(true);
    AdapterConnectionIdentitySchema.parse(account);

    const runtimeContextPath = path.join(fixturesDir, "runtime_context.json");
    // RuntimeContext is a supporting fixture, not a published schema definition.
    expect(loadJSON(runtimeContextPath)).toMatchObject({
      platform: "discord",
      connection_id: "echo-bot",
    });
    expect(readAdapterRuntimeContextFile(runtimeContextPath)).toMatchObject({
      platform: "discord",
      connection_id: "echo-bot",
    });

    const controlInputs = loadJSONL(path.join(fixturesDir, "control_input_frames.jsonl"));
    for (const frame of controlInputs) {
      expect(get("AdapterServeInputFrame")(frame)).toBe(true);
      AdapterServeInputFrameSchema.parse(frame);
    }

    const controlOutputs = loadJSONL(path.join(fixturesDir, "control_output_frames.jsonl"));
    for (const frame of controlOutputs) {
      expect(get("AdapterServeOutputFrame")(frame)).toBe(true);
      AdapterServeOutputFrameSchema.parse(frame);
    }
  });

  it("TS SDK schemas round-trip canonical fixtures without losing contract fields", () => {
    const dir = contractDir();
    const schemaPath = path.join(dir, "adapter-protocol.schema.json");
    const schema = loadJSON(schemaPath) as Record<string, unknown>;

    const ajv = new Ajv2020({ allErrors: true, strict: true });
    ajv.addSchema(schema);

    const id = String(schema["$id"] ?? "");
    expect(id).toMatch(/^https?:\/\//u);

    const get = (ref: string) => {
      const v = ajv.getSchema(`${id}#/$defs/${ref}`);
      if (!v) {
        throw new Error(`missing schema ref: ${ref}`);
      }
      return v;
    };

    const fixturesDir = path.join(dir, "fixtures");

    const roundTrip = <T>(ref: string, name: string, parse: (value: unknown) => T) => {
      const parsed = parse(loadJSON(path.join(fixturesDir, name)));
      const encoded = JSON.parse(JSON.stringify(parsed)) as unknown;
      expect(get(ref)(encoded)).toBe(true);
    };

    roundTrip("AdapterInfo", "adapter_info.json", (value) => AdapterInfoSchema.parse(value));
    roundTrip("AdapterInboundRecord", "inbound_record.json", (value) =>
      AdapterInboundRecordSchema.parse(value),
    );
    roundTrip("AdapterHealth", "adapter_health.json", (value) => AdapterHealthSchema.parse(value));
    roundTrip("AdapterConnectionIdentity", "adapter_connection_identity.json", (value) =>
      AdapterConnectionIdentitySchema.parse(value),
    );
  });
});

describe("opaque record payload", () => {
  it("preserves the exact adapter-defined payload object", () => {
    const parsed = AdapterInboundRecordSchema.parse({
      operation: "record.ingest",
      routing: {
        platform: "alibaba",
        connection_id: "moonsleep-alibaba",
        sender_id: "supplier",
        receiver_id: "moonsleep",
        container_kind: "direct",
        container_id: "conversation-1",
      },
      payload: {
        external_record_id: "alibaba:message:1:revision",
        timestamp: 1784710800000,
        content: "sanitized supplier message",
        content_type: "text",
        payload: {
          provider_object_json: '{"messageId":"1"}',
          provider_object_sha256: "a".repeat(64),
        },
      },
    });

    expect(parsed.payload.payload).toEqual({
      provider_object_json: '{"messageId":"1"}',
      provider_object_sha256: "a".repeat(64),
    });
  });

  it("accepts the checkpoint line fixture and the version 2 runtime context", () => {
    const dir = contractDir();
    const line = loadJSON(path.join(dir, "fixtures", "checkpoint_line.json"));
    expect(() => AdapterCheckpointLineSchema.parse(line)).not.toThrow();
    const context = readAdapterRuntimeContextFile(path.join(dir, "fixtures", "runtime_context_v2.json"));
    expect(context.checkpoints).toEqual({
      "monitor/history": (line as { value: unknown }).value,
    });
    const legacy = readAdapterRuntimeContextFile(path.join(dir, "fixtures", "runtime_context.json"));
    expect(legacy.checkpoints).toBeUndefined();
  });
});
