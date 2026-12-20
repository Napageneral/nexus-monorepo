// Structural subset of the module job context. No environment, raw storage or host filesystem.
export interface JobScriptContext {
  job: { id: string; name: string; config: Record<string, unknown>; description: string | null };
  run: { id: string; created_at: string; trigger_source: string | null };
  now: Date;
  abortSignal: AbortSignal;
  input: Record<string, unknown>;
  log: { warn(message: string): void; info(message: string): void };
  invoke<T = unknown>(method: string, params: Record<string, unknown>): Promise<T>;
}

export const MOONSLEEP_SUPPLY_OPERATIONS_INSPECT_OPERATION_ID =
  "moonsleep.supply_operations.inspect";

type Row = Record<string, unknown>;
type Session = Row & { id: string };
function checkedSession(session: Session, ctx: JobScriptContext) {
  if (
    !session.id.startsWith("session:moonsleep-supply-operations:") ||
    session.entity_id !== ctx.job.config.agent_entity_id ||
    session.workspace_id !== ctx.job.config.workspace_id
  ) {
    throw new Error("Unexpected supply session owner");
  }
  // Only the binding fields may cross the boundary, even if a runtime returns more.
  return {
    id: session.id,
    entity_id: session.entity_id,
    workspace_id: session.workspace_id,
    role_config_id: session.role_config_id,
    model_config_id: session.model_config_id,
    parent_session_id: session.parent_session_id,
    status: session.status,
  };
}
export interface SessionAccess {
  listAgentSessions(query: {
    workspace_id: string;
    entity_id: string;
    limit: number;
  }): Promise<Session[]>;
  listAgentSessionMessages(sessionId: string, limit: number): Promise<{ role: string }[]>;
  upsertAgentSession(session: Session): Promise<unknown>;
}

// Required owner contracts for a future handoff. Binding must be scoped by the owner
// to this job's configured reader, role, model and workspace. Never fall back to a DSN.
export function sessionAccess(ctx: JobScriptContext): SessionAccess {
  return {
    async listAgentSessions(query) {
      const { sessions } = await ctx.invoke<{ sessions: Session[] }>(
        "moonsleep.supply_operations.sessions.list",
        query,
      );
      if (!Array.isArray(sessions)) throw new Error("Missing supply sessions");
      return sessions.map((session) => checkedSession(session, ctx));
    },
    async listAgentSessionMessages(session_id, limit) {
      const { roles } = await ctx.invoke<{ roles: string[] }>(
        "moonsleep.supply_operations.sessions.roles",
        { session_id, limit },
      );
      return roles.map((role) => ({ role }));
    },
    async upsertAgentSession(session) {
      const binding = checkedSession(session, ctx);
      if (
        binding.role_config_id !== ctx.job.config.role_config_id ||
        binding.model_config_id !== ctx.job.config.model_config_id ||
        binding.status !== "active"
      ) {
        throw new Error("Unexpected supply reader binding");
      }
      const result = await ctx.invoke<{ session_id: string }>(
        "moonsleep.supply_operations.sessions.bind",
        {
          session: binding,
          updated_at: session.updated_at,
        },
      );
      if (result.session_id !== session.id) throw new Error("Supply session binding mismatch");
      return result;
    },
  };
}
