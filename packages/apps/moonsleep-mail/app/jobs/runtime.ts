import { mailJobs } from "../hooks/runtime-work.js";

type Row = Record<string, unknown>;
export type DerivedRecordLookupRequest = {
  source_record_id: string;
  producer_id: string;
  producer_version: string;
  assertion_id: string;
};

// Only attempt-scoped services cross the worker boundary.
export interface MailWorker {
  job: { id: string; name: string; config: Row };
  input: Row;
  log: { info(message: string): void; warn(message: string): void };
  invoke(method: string, params: Row): Promise<unknown>;
  derivedRecords: {
    lookup(
      request: DerivedRecordLookupRequest,
    ): Promise<{ record_id: string; assertion: Row } | null>;
    commit(
      request: DerivedRecordLookupRequest & { assertion: Row },
    ): Promise<{ record_id: string }>;
  };
  models: {
    generateStructured(request: {
      model: string;
      prompt: string;
      system: string;
      schema_name: string;
      schema: Row;
      reasoning_effort: "low";
      max_output_tokens: number;
      timeout_ms: number;
    }): Promise<{
      value: Row;
      model: string;
      response_id: unknown;
      request_sha256: string;
      usage: unknown;
    }>;
  };
}

export interface JobScriptContext extends MailWorker {
  invoke<T = unknown>(method: string, params: Row): Promise<T>;
}

export function isIdempotencyPayloadMismatch(error: unknown): boolean {
  return error instanceof Error && error.message.includes("idempotency_key_payload_mismatch");
}

// This is a second boundary inside the module. The installed definition must
// independently restrict the worker bridge when ownership eventually switches.
export function mailHandler<T>(
  name: keyof typeof mailJobs,
  execute: (ctx: JobScriptContext) => Promise<T>,
) {
  const spec = mailJobs[name];
  function requireService(service: string) {
    if (!spec.services.includes(service)) {
      throw new Error(`${name} cannot call ${service}`);
    }
  }
  return async (ctx: MailWorker): Promise<T> => {
    if (ctx.job.name !== name) throw new Error(`Expected mail job ${name}`);
    return execute({
      job: ctx.job,
      input: ctx.input,
      log: ctx.log,
      invoke<R>(method: string, params: Row) {
        if (!spec.runtime_method_allowlist.includes(method)) {
          throw new Error(`${name} cannot call ${method}`);
        }
        return ctx.invoke(method, params) as Promise<R>;
      },
      derivedRecords: {
        lookup(request) {
          requireService("derivedRecords.lookup");
          return ctx.derivedRecords.lookup(request);
        },
        commit(request) {
          requireService("derivedRecords.commit");
          return ctx.derivedRecords.commit(request);
        },
      },
      models: {
        generateStructured(request) {
          requireService("models.generateStructured");
          return ctx.models.generateStructured(request);
        },
      },
    });
  };
}
