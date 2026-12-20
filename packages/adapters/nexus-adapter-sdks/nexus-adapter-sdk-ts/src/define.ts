import type {
  AdapterConnectionIdentity,
  AdapterAuthManifest,
  AdapterHealth,
  AdapterInboundRecord,
  AdapterInfo,
  AdapterMethod,
  AdapterMethodCatalog,
  AdapterMethodContextHints,
  AdapterOperation,
  AdapterSetupResult,
  ChannelCapabilities,
} from "./protocol.js";
import type {
  AdapterContext,
  AdapterDefinition,
  AdapterMethodInvokeRequest,
  AdapterOperations,
  AdapterSetupRequest,
  AdapterBackfillWindow,
} from "./run.js";

type MaybePromise<T> = T | Promise<T>;

export type DefinedAdapterContext<TClient> = AdapterContext & {
  connectionId?: string;
  client: TClient | undefined;
};

export type DeclaredAdapterMethod<TClient> = {
  description?: string | null;
  action?: "read" | "write";
  params?: Record<string, unknown> | null;
  response?: Record<string, unknown> | null;
  connection_required?: boolean;
  mutates_remote?: boolean;
  context_hints?: AdapterMethodContextHints;
  handler: (
    ctx: DefinedAdapterContext<TClient>,
    req: AdapterMethodInvokeRequest,
  ) => MaybePromise<unknown>;
};

const setupSteps = ["start", "submit", "status", "cancel"] as const;

export type DefineAdapterConfig<TClient> = {
  platform: string;
  name: string;
  version: string;
  multi_account?: boolean;
  credential_service?: string;
  /**
   * Opt in to `--payload-file <path>` (always accepted by `runAdapter`): adapter.info then says
   * `supports_payload_file: true`, and the runtime sends payloads over 64 KiB as a private file
   * instead of one inline `--payload-json` argument. Absent, adapter.info is unchanged.
   */
  supportsPayloadFile?: boolean;
  auth?: AdapterAuthManifest;
  capabilities: ChannelCapabilities;
  methodCatalog?: AdapterMethodCatalog;
  client?: {
    create?: (args: { ctx: AdapterContext; connectionId?: string }) => MaybePromise<TClient>;
  };
  connection?: {
    connections?: (ctx: DefinedAdapterContext<TClient>) => MaybePromise<AdapterConnectionIdentity[]>;
    health?: (ctx: DefinedAdapterContext<TClient>) => MaybePromise<Omit<AdapterHealth, "connection_id">>;
  };
  ingest?: {
    monitor?: (
      ctx: DefinedAdapterContext<TClient>,
      emit: (record: AdapterInboundRecord) => void,
    ) => MaybePromise<void>;
    backfill?: (
      ctx: DefinedAdapterContext<TClient>,
      args: Omit<AdapterBackfillWindow, "connection_id">,
      emit: (record: AdapterInboundRecord) => void,
    ) => MaybePromise<void>;
  };
  setup?: {
    [Step in typeof setupSteps[number]]?: (
      ctx: DefinedAdapterContext<TClient>,
      req: AdapterSetupRequest,
    ) => MaybePromise<AdapterSetupResult>;
  };
  serve?: AdapterOperations["adapter.serve.start"];
  methods?: Record<string, DeclaredAdapterMethod<TClient>>;
};

export function method<TClient>(
  declaration: DeclaredAdapterMethod<TClient>,
): DeclaredAdapterMethod<TClient> {
  return declaration;
}

export function defineAdapter<TClient = unknown>(
  config: DefineAdapterConfig<TClient>,
): AdapterDefinition {
  const methodDefinitions = config.methods ?? {};

  async function contextFor(ctx: AdapterContext, { connection_id: connectionId }: { connection_id?: string }) {
    const client = config.client?.create ? await config.client.create({ ctx, connectionId }) : undefined;
    return { ...ctx, connectionId, client };
  }

  const operations: AdapterOperations = {
    "adapter.info": async () => buildAdapterInfo(config, methodDefinitions),
    "adapter.connections.list": async (ctx) => {
      const definedCtx = await contextFor(ctx, ctx.runtime ?? {});
      if (config.connection?.connections) {
        return await config.connection.connections(definedCtx);
      }
      return defaultConnections(ctx);
    },
    "adapter.health": async (ctx, args) => {
      const definedCtx = await contextFor(ctx, args);
      const result = config.connection?.health
        ? await config.connection.health(definedCtx)
        : { connected: true };
      return { ...result, connection_id: args.connection_id };
    },
    methods: Object.fromEntries(
      Object.entries(methodDefinitions).map(([name, declaration]) => [
        name,
        async (ctx: AdapterContext, req: AdapterMethodInvokeRequest) => {
          const definedCtx = await contextFor(ctx, req);
          return await declaration.handler(definedCtx, req);
        },
      ]),
    ),
  };

  if (config.ingest?.monitor) {
    operations["adapter.monitor.start"] = async (ctx, args, emit) => {
      const definedCtx = await contextFor(ctx, args);
      await config.ingest!.monitor!(definedCtx, emit);
    };
  }

  if (config.ingest?.backfill) {
    operations["records.backfill"] = async (ctx, args, emit) => {
      const definedCtx = await contextFor(ctx, args);
      await config.ingest!.backfill!(definedCtx, {
        since: args.since,
        ...(args.to ? { to: args.to } : {}),
      }, emit);
    };
  }

  for (const step of setupSteps) {
    if (config.setup?.[step]) {
      operations[`adapter.setup.${step}`] = async (ctx, req) => {
        const definedCtx = await contextFor(ctx, req);
        return await config.setup![step]!(definedCtx, req);
      };
    }
  }

  if (config.serve) {
    operations["adapter.serve.start"] = config.serve;
  }

  return { operations };
}

function defaultConnections(ctx: AdapterContext): AdapterConnectionIdentity[] {
  const connectionId = ctx.runtime?.connection_id?.trim();
  if (!connectionId) return [];
  return [{
    id: connectionId,
    status: "ready",
    ...(ctx.runtime?.credential?.ref ? { credential_ref: ctx.runtime.credential.ref } : {}),
  }];
}

function buildAdapterInfo<TClient>(
  config: DefineAdapterConfig<TClient>,
  methods: Record<string, DeclaredAdapterMethod<TClient>>,
): AdapterInfo {
  const operations: AdapterOperation[] = [
    "adapter.info",
    "adapter.connections.list",
    "adapter.health",
    ...(config.ingest?.monitor ? (["adapter.monitor.start"] as const) : []),
    ...(config.ingest?.backfill ? (["records.backfill"] as const) : []),
    ...setupSteps.filter((step) => config.setup?.[step]).map((step) => `adapter.setup.${step}` as const),
    ...(config.serve ? (["adapter.serve.start"] as const) : []),
  ];

  const methodDescriptors = Object.entries(methods).map(([name, declaration]) =>
    buildMethodDescriptor(config, name, declaration),
  );

  const methodCatalog = config.methodCatalog ??
    (methodDescriptors.length ? { source: "manifest" as const, namespace: config.platform } : undefined);

  return {
    platform: config.platform,
    name: config.name,
    version: config.version,
    operations,
    methods: methodDescriptors,
    ...(config.credential_service ? { credential_service: config.credential_service } : {}),
    multi_account: config.multi_account ?? false,
    ...(config.supportsPayloadFile === true ? { supports_payload_file: true } : {}),
    platform_capabilities: config.capabilities,
    ...(config.auth ? { auth: config.auth } : {}),
    ...(methodCatalog ? { methodCatalog } : {}),
  };
}

function buildMethodDescriptor<TClient>(
  config: DefineAdapterConfig<TClient>,
  name: string,
  declaration: DeclaredAdapterMethod<TClient>,
): AdapterMethod {
  return {
    name,
    ...(declaration.description !== undefined ? { description: declaration.description } : {}),
    ...(declaration.action ? { action: declaration.action } : {}),
    ...(declaration.params ? { params: declaration.params } : {}),
    ...(declaration.response ? { response: declaration.response } : {}),
    connection_required: declaration.connection_required ?? true,
    mutates_remote:
      typeof declaration.mutates_remote === "boolean"
        ? declaration.mutates_remote
        : declaration.action === "write",
    context_hints: declaration.context_hints ?? { params: {} },
    origin: {
      package_kind: "adapter",
      package_id: config.platform,
      package_version: config.version,
      declaration_mode: "manifest",
      declaration_source: "adapter.info",
      namespace: config.platform,
    },
  } as AdapterMethod;
}
