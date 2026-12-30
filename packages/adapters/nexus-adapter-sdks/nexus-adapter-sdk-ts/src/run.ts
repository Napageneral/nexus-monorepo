import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync } from "node:fs";
import { createAdapterLogger, patchConsoleToStderr, type AdapterLogger } from "./logger.js";
import { serializeJSONLine, writeJSONLine } from "./io.js";
import { createAdapterServeSession, type AdapterServeSession } from "./serve.js";
import {
  AdapterConnectionIdentitySchema,
  AdapterHealthSchema,
  AdapterInboundRecordSchema,
  AdapterInfoSchema,
  AdapterSetupResultSchema,
  type AdapterConnectionIdentity,
  type AdapterHealth,
  type AdapterInboundRecord,
  type AdapterInfo,
  type AdapterSetupResult,
} from "./protocol.js";
import {
  loadAdapterRuntimeContext,
  requireAdapterRuntimeContext,
  type AdapterRuntimeContext,
} from "./runtime-context.js";

export type AdapterContext = {
  signal: AbortSignal;
  runtime: AdapterRuntimeContext | null;
  log: AdapterLogger;
  stdout: NodeJS.WriteStream;
  stderr: NodeJS.WriteStream;
};

export type AdapterSetupRequest = {
  connection_id?: string;
  session_id?: string;
  payload?: Record<string, unknown>;
};

export type AdapterMethodInvokeRequest = {
  connection_id?: string;
  payload?: Record<string, unknown>;
};

export type AdapterBackfillWindow = {
  connection_id: string;
  since: Date;
  to?: Date;
};

export type RecordEmitter = {
  (record: AdapterInboundRecord): void;
  /** Await before advancing state. Plain callbacks supplied by direct callers still work. */
  async?: (record: AdapterInboundRecord) => Promise<void>;
};

export type AdapterOperations = {
  "adapter.info"?: (ctx: AdapterContext) => AdapterInfo | Promise<AdapterInfo>;
  "adapter.monitor.start"?: (
    ctx: AdapterContext,
    args: { connection_id: string },
    emit: RecordEmitter,
  ) => void | Promise<void>;
  "records.backfill"?: (
    ctx: AdapterContext,
    args: AdapterBackfillWindow,
    emit: RecordEmitter,
  ) => void | Promise<void>;
  "adapter.health"?: (
    ctx: AdapterContext,
    args: { connection_id: string },
  ) => AdapterHealth | Promise<AdapterHealth>;
  "adapter.connections.list"?: (ctx: AdapterContext) => AdapterConnectionIdentity[] | Promise<AdapterConnectionIdentity[]>;
  "adapter.setup.start"?: (
    ctx: AdapterContext,
    req: AdapterSetupRequest,
  ) => AdapterSetupResult | Promise<AdapterSetupResult>;
  "adapter.setup.submit"?: (
    ctx: AdapterContext,
    req: AdapterSetupRequest,
  ) => AdapterSetupResult | Promise<AdapterSetupResult>;
  "adapter.setup.status"?: (
    ctx: AdapterContext,
    req: AdapterSetupRequest,
  ) => AdapterSetupResult | Promise<AdapterSetupResult>;
  "adapter.setup.cancel"?: (
    ctx: AdapterContext,
    req: AdapterSetupRequest,
  ) => AdapterSetupResult | Promise<AdapterSetupResult>;
  "adapter.serve.start"?: (
    ctx: AdapterContext,
    args: { connection_id: string },
    session: AdapterServeSession,
  ) => void | Promise<void>;
  methods?: Record<
    string,
    (ctx: AdapterContext, req: AdapterMethodInvokeRequest) => unknown | Promise<unknown>
  >;
};

export type AdapterDefinition = {
  operations: AdapterOperations;
};

export type RunAdapterOptions = {
  argv?: string[];
  env?: NodeJS.ProcessEnv;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WriteStream;
  stderr?: NodeJS.WriteStream;
  requireRuntimeContext?: boolean;
  validateOutput?: boolean;
  patchConsole?: boolean;
  installSignalHandlers?: boolean;
};

export async function runAdapter(adapter: AdapterDefinition, opts: RunAdapterOptions = {}): Promise<number> {
  const argv = opts.argv ?? process.argv;
  const env = opts.env ?? process.env;
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;
  const requireRuntimeContext = opts.requireRuntimeContext ?? true;
  const validateOutput = opts.validateOutput ?? true;
  const doPatchConsole = opts.patchConsole ?? true;
  const installSignalHandlers = opts.installSignalHandlers ?? true;

  const command = String(argv[2] ?? "").trim();
  const args = argv.slice(3);

  const verbose = args.includes("--verbose") || args.includes("-v");
  const log = createAdapterLogger({ verbose, stderr });

  if (doPatchConsole) {
    patchConsoleToStderr(log);
  }

  if (!command || command === "help" || command === "--help" || command === "-h") {
    printUsage(argv[1] ?? "adapter", stderr);
    return command ? 0 : 1;
  }

  const filteredArgs = args.filter((a) => a !== "--verbose" && a !== "-v");

  const controller = new AbortController();
  let runtime: AdapterRuntimeContext | null = null;
  const commandNeedsRuntimeContext =
    command !== "adapter.info" &&
    command !== "adapter.setup.start" &&
    command !== "adapter.setup.submit" &&
    command !== "adapter.setup.status" &&
    command !== "adapter.setup.cancel";
  if (commandNeedsRuntimeContext) {
    try {
      runtime = requireRuntimeContext ? requireAdapterRuntimeContext(env) : loadAdapterRuntimeContext(env);
    } catch (err) {
      log.error("%s", errorToString(err));
      return 1;
    }
  }

  const ctx: AdapterContext = {
    signal: controller.signal,
    runtime,
    log,
    stdout,
    stderr,
  };

  const operations = adapter.operations;
  function requireOperation<K extends keyof AdapterOperations>(name: K) {
    const handler = operations[name];
    if (!handler) throw new Error(String(name) + " not supported by this adapter");
    return handler;
  }

  const payloadFor = (record: AdapterInboundRecord) =>
    validateOutput ? AdapterInboundRecordSchema.parse(record) : record;
  // Synchronous adapters can write a checkpoint immediately after emit. Never queue
  // their records behind a promise, which would let the checkpoint overtake them.
  const emit: RecordEmitter = (record) => writeJSONLine(stdout, payloadFor(record));
  emit.async = async (record) => {
    const line = serializeJSONLine(payloadFor(record));
    try {
      await writeRecord(stdout, line, ctx.signal);
    } catch (error) {
      controller.abort(error);
      throw error;
    }
  };

  const shutdown = new DOMException("Adapter shutdown requested", "AbortError");
  const onSignal = () => controller.abort(shutdown);
  if (installSignalHandlers) {
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  }
  try {
    switch (command) {
      case "adapter.info": {
        const handler = requireOperation("adapter.info");
        const info = await handler(ctx);
        writeJSONLine(stdout, validateOutput ? AdapterInfoSchema.parse(info) : info);
        return 0;
      }
      case "adapter.monitor.start": {
        const handler = requireOperation("adapter.monitor.start");
        const connectionID = requireFlag(filteredArgs, "--connection");
        ctx.log.info("monitor starting for connection %s", JSON.stringify(connectionID));
        await handler(ctx, { connection_id: connectionID }, emit);
        ctx.log.info("monitor stopped cleanly");
        return 0;
      }
      case "records.backfill": {
        const handler = requireOperation("records.backfill");
        const connectionID = requireFlag(filteredArgs, "--connection");
        const sinceRaw = requireFlag(filteredArgs, "--since");
        const since = parseDate(sinceRaw);
        const toRaw = readFlag(filteredArgs, "--to");
        const to = toRaw ? parseDate(toRaw) : undefined;
        if (to && to.getTime() < since.getTime()) {
          throw new Error("--to must be greater than or equal to --since");
        }
        ctx.log.info(
          "backfill starting for connection %s since %s",
          JSON.stringify(connectionID),
          since.toISOString(),
        );
        await handler(ctx, { connection_id: connectionID, since, ...(to ? { to } : {}) }, emit);
        ctx.log.info("backfill completed");
        return 0;
      }
      case "adapter.health": {
        const handler = requireOperation("adapter.health");
        const connectionID = requireFlag(filteredArgs, "--connection");
        try {
          const health = await handler(ctx, { connection_id: connectionID });
          writeJSONLine(stdout, validateOutput ? AdapterHealthSchema.parse(health) : health);
          return 0;
        } catch (err) {
          const health: AdapterHealth = {
            connected: false,
            connection_id: connectionID,
            error: errorToString(err),
          };
          writeJSONLine(stdout, validateOutput ? AdapterHealthSchema.parse(health) : health);
          return 0;
        }
      }
      case "adapter.connections.list": {
        const handler = requireOperation("adapter.connections.list");
        const accounts = await handler(ctx);
        const payload = validateOutput ? zArray(AdapterConnectionIdentitySchema).parse(accounts) : accounts;
        writeJSONLine(stdout, payload);
        return 0;
      }
      case "adapter.setup.start":
      case "adapter.setup.submit":
      case "adapter.setup.status":
      case "adapter.setup.cancel": {
        const handler = requireOperation(command);
        const req = readRequest(filteredArgs, command === "adapter.setup.start" ? "optional" : "required");
        const result = await handler(ctx, req);
        writeJSONLine(stdout, validateOutput ? AdapterSetupResultSchema.parse(result) : result);
        return 0;
      }
      case "adapter.serve.start": {
        const handler = requireOperation("adapter.serve.start");
        const connectionID = requireFlag(filteredArgs, "--connection");
        const session = createAdapterServeSession({
          stdin,
          stdout,
          signal: ctx.signal,
          validateFrames: validateOutput,
          log: ctx.log,
        });
        await handler(ctx, { connection_id: connectionID }, session);
        return 0;
      }
      default: {
        const handler = operations.methods?.[command];
        if (!handler) {
          stderr.write(`unknown command: ${command}\n`);
          printUsage(argv[1] ?? "adapter", stderr);
          return 1;
        }
        const result = await handler(ctx, readRequest(filteredArgs, "absent"));
        writeJSONLine(stdout, result ?? {});
        return 0;
      }
    }
  } catch (err) {
    if (err === shutdown && command === "adapter.monitor.start") return 0;
    log.error("%s", errorToString(err));
    return 1;
  } finally {
    if (installSignalHandlers) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
  }
}

// A true write result only means there is room in the buffer. Even that write
// can fail asynchronously (e.g. EPIPE), so also wait for its completion callback.
async function writeRecord(stdout: NodeJS.WriteStream, line: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (stdout.errored) throw stdout.errored;
  if (stdout.destroyed || stdout.closed || stdout.writableEnded) throw new Error("stdout is closed");

  let cleanup: () => void;
  await new Promise<void>((resolve, reject) => {
    let written = false;
    let drained = false;
    const onDrain = () => {
      drained = true;
      if (written) resolve();
    };
    const onClose = () => reject(stdout.errored ?? new Error("stdout closed during record write"));
    const onAbort = () => reject(signal.reason);
    cleanup = () => {
      stdout.off("drain", onDrain);
      stdout.off("error", reject);
      stdout.off("close", onClose);
      stdout.off("finish", onClose);
      signal.removeEventListener("abort", onAbort);
    };
    stdout.on("error", reject);
    stdout.on("close", onClose);
    stdout.on("finish", onClose);
    signal.addEventListener("abort", onAbort);
    const accepted = stdout.write(line, (error) => {
      // Node calls this before emitting "error". Keep the listener through that event.
      if (error) return process.nextTick(reject, error);
      written = true;
      if (drained) resolve();
    });
    if (accepted) onDrain();
    else stdout.once("drain", onDrain);
  }).finally(() => cleanup());
}

function printUsage(name: string, stderr: NodeJS.WriteStream): void {
  stderr.write(`Usage: ${name} <operation> [flags]\n\n`);
  stderr.write("Operations:\n");
  stderr.write("  adapter.info\n");
  stderr.write("  adapter.monitor.start --connection <id>\n");
  stderr.write("  records.backfill --connection <id> --since <date> [--to <date>]\n");
  stderr.write("  adapter.health --connection <id>\n");
  stderr.write("  adapter.connections.list\n");
  stderr.write(
    "  adapter.setup.start [--connection <id>] [--session-id <id>] [--payload-json <json> | --payload-file <path>]\n",
  );
  stderr.write(
    "  adapter.setup.submit --session-id <id> [--connection <id>] [--payload-json <json> | --payload-file <path>]\n",
  );
  stderr.write("  adapter.setup.status --session-id <id> [--connection <id>]\n");
  stderr.write("  adapter.setup.cancel --session-id <id> [--connection <id>]\n");
  stderr.write("  adapter.serve.start --connection <id>\n");
  stderr.write("  <namespace.method> [--connection <id>] [--payload-json <json> | --payload-file <path>]\n\n");
  stderr.write("Global flags:\n");
  stderr.write("  --verbose, -v                     Enable debug logging\n");
}

function readFlag(args: string[], name: string): string | undefined {
  const eqPrefix = `${name}=`;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === name) {
      const v = args[i + 1];
      return typeof v === "string" ? v : undefined;
    }
    if (a.startsWith(eqPrefix)) {
      return a.slice(eqPrefix.length);
    }
  }
  return undefined;
}

function requireFlag(args: string[], name: string): string {
  const v = readFlag(args, name);
  if (!v || !v.trim()) {
    throw new Error(`Missing required flag: ${name}`);
  }
  return v;
}

function parseJsonObjectFlag(raw: string, flagName: "--payload-json" | "--payload-file"): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (flagName === "--payload-file") {
      throw new Error("--payload-file must contain valid JSON");
    }
    throw new Error(`${flagName} must be valid JSON: ${errorToString(error)}`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`${flagName} must decode to a JSON object`);
  }
  return parsed;
}

/**
 * The payload of a method or setup call: inline `--payload-json`, or `--payload-file <path>`, which
 * the runtime uses for a payload over 64 KiB when adapter.info says `supports_payload_file`. Never
 * both. The file is opened once without following a link, must be a regular file, and is read
 * from that one descriptor. Its content is never quoted in an error: it can be a document body.
 */
function readPayloadFlags(args: string[]): Record<string, unknown> | undefined {
  const payloadRaw = readFlag(args, "--payload-json");
  const payloadFile = readFlag(args, "--payload-file");
  if (payloadRaw?.trim() && payloadFile?.trim()) {
    throw new Error("--payload-json and --payload-file are mutually exclusive");
  }
  if (payloadFile?.trim()) {
    return readPayloadFile(payloadFile);
  }
  return payloadRaw ? parseJsonObjectFlag(payloadRaw, "--payload-json") : undefined;
}

function readPayloadFile(filePath: string): Record<string, unknown> {
  // O_NONBLOCK: a FIFO in place of the file is refused below instead of blocking the open.
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch (error) {
    if (isRecord(error) && error.code === "ELOOP") {
      throw new Error("--payload-file must be a regular file, not a link");
    }
    throw new Error(`--payload-file could not be read: ${errorToString(error)}`);
  }
  let raw: string;
  try {
    if (!fstatSync(fd).isFile()) {
      throw new Error("--payload-file must be a regular file");
    }
    raw = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  return parseJsonObjectFlag(raw, "--payload-file");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readRequest(args: string[], session: "required" | "optional" | "absent"): AdapterSetupRequest {
  const connectionID = readFlag(args, "--connection");
  const sessionID = session === "required"
    ? requireFlag(args, "--session-id")
    : session === "optional" ? readFlag(args, "--session-id") : undefined;
  const payload = readPayloadFlags(args);
  return {
    ...(connectionID ? { connection_id: connectionID } : {}),
    ...(sessionID ? { session_id: sessionID } : {}),
    ...(payload ? { payload } : {}),
  };
}

function parseDate(s: string): Date {
  const trimmed = s.trim();
  if (!trimmed) {
    throw new Error("date is required");
  }

  const parsed = Date.parse(trimmed);
  if (!Number.isNaN(parsed)) {
    return new Date(parsed);
  }

  const m = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(trimmed);
  if (m) {
    return new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00Z`);
  }

  throw new Error("unrecognized date format (expected ISO 8601 or YYYY-MM-DD)");
}

function errorToString(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function zArray<T>(schema: { parse: (value: unknown) => T }): { parse: (value: unknown) => T[] } {
  return {
    parse: (value: unknown) => {
      if (!Array.isArray(value)) {
        throw new Error("expected array");
      }
      return value.map((v) => schema.parse(v));
    },
  };
}
