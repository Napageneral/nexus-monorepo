// Structural subset of Nex JobScriptContext. No storage, credentials or runtime escape hatch.
type Row = Record<string, unknown>;

type RuntimeMethod =
  | "agents.sessions.send"
  | "jobs.idempotency.list"
  | "jobs.invoke"
  | "jobs.runs.list"
  | "records.get"
  | "records.list";

type Identity = {
  source_record_id: string;
  producer_id: string;
  producer_version: string;
  assertion_id: string;
};

export interface JobScriptContext {
  job: { id: string; name: string; description: string | null; config: Row };
  input: Row;
  now: Date;
  invoke<T = unknown>(method: RuntimeMethod, params: Row): Promise<T>;
  log: { info(message: string): void; warn(message: string): void };
  derivedRecords: {
    lookup(identity: Identity): Promise<{ record_id: string; assertion: Row } | null>;
    commit(request: Identity & { assertion: Row }): Promise<{ record_id: string }>;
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
      response_id: string | null;
      request_sha256: string;
      usage: unknown;
    }>;
  };
}
