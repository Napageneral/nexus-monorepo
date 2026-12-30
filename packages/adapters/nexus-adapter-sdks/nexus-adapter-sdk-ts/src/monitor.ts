import type { AdapterInboundRecord } from "./protocol.js";
import type { DefinedAdapterContext } from "./define.js";
import type { AdapterDefinition } from "./run.js";
import { sleepWithSignal } from "./retry.js";

export type EmitFunc = (record: AdapterInboundRecord) => void;

type MaybePromise<T> = T | Promise<T>;

type PollContext<TClient> = { ctx: DefinedAdapterContext<TClient>; connectionId: string };
type PageState<TClient, TCursor> = PollContext<TClient> & { cursor: TCursor | undefined };
type PageArgs<TClient, TCursor, TPage> = PageState<TClient, TCursor> & { page: TPage };
type CursorCallback<Args, TCursor> = (args: Args) => MaybePromise<TCursor | undefined>;

type PageConfig<TClient, TCursor, TPage, TItem, Window, Page = PageArgs<TClient, TCursor, TPage>> = {
  initialCursor?: CursorCallback<PollContext<TClient> & Window, TCursor>;
  poll: (args: PageState<TClient, TCursor> & Window & { signal: AbortSignal }) => MaybePromise<TPage>;
  items: (page: TPage) => Iterable<TItem>;
  toRecord: (args: Page & { item: TItem }) => MaybePromise<AdapterInboundRecord | AdapterInboundRecord[] | null | undefined>;
  nextCursor?: CursorCallback<Page & { item: TItem }, TCursor>;
  pageCursor?: CursorCallback<Page, TCursor>;
};

export type PollConfig<TClient, TCursor, TPage, TItem> = PageConfig<TClient, TCursor, TPage, TItem, unknown> & {
  idleMs?: number;
  errorDelayMs?: number;
};

export type MonitorHandler = NonNullable<AdapterDefinition["operations"]["adapter.monitor.start"]>;

export type BackfillHandler = NonNullable<AdapterDefinition["operations"]["records.backfill"]>;

export type PollBackfillConfig<TClient, TCursor, TPage, TItem> =
  PageConfig<TClient, TCursor, TPage, TItem, { since: Date }> & {
    hasMore?: (args: PageArgs<TClient, TCursor, TPage> & { itemCount: number }) => MaybePromise<boolean>;
  };

async function emitPage<TClient, TCursor, TPage, TItem>(
  config: PollConfig<TClient, TCursor, TPage, TItem> | PollBackfillConfig<TClient, TCursor, TPage, TItem>,
  state: PageState<TClient, TCursor>,
  page: TPage,
  emit: EmitFunc,
) {
  let emitted = 0;
  let itemCount = 0;
  for (const item of config.items(page)) {
    itemCount += 1;
    const result = await config.toRecord({ ...state, page, item });
    const records = !result ? [] : Array.isArray(result) ? result : [result];
    for (const record of records) {
      emit(record);
      emitted += 1;
    }
    if (config.nextCursor) {
      state.cursor = await config.nextCursor({ ...state, page, item });
    }
  }
  if (config.pageCursor) {
    state.cursor = await config.pageCursor({ ...state, page });
  }
  return { emitted, itemCount };
}

export function pollMonitor<TClient, TCursor, TPage, TItem>(
  config: PollConfig<TClient, TCursor, TPage, TItem>,
): (ctx: DefinedAdapterContext<TClient>, emit: EmitFunc) => Promise<void> {
  return async (ctx, emit) => {
    // Retry from the last completed item even when a later item fails.
    const state = initialState<TClient, TCursor>(ctx);
    if (config.initialCursor) {
      state.cursor = await config.initialCursor({ ctx, connectionId: state.connectionId });
    }
    const idleMs = Math.max(0, Math.trunc(config.idleMs ?? 0));
    const errorDelayMs = Math.max(0, Math.trunc(config.errorDelayMs ?? 1_000));

    while (!ctx.signal.aborted) {
      try {
        const page = await config.poll({ ...state, signal: ctx.signal });
        const { emitted } = await emitPage(config, state, page, emit);
        if (emitted > 0) {
          ctx.log.debug("emitted %d records", emitted);
        }
        if (idleMs > 0) {
          await sleepWithSignal(ctx.signal, idleMs);
        }
      } catch (err) {
        if (ctx.signal.aborted) {
          break;
        }
        ctx.log.error("poll monitor error: %s", err instanceof Error ? err.message : String(err));
        if (errorDelayMs > 0) {
          await sleepWithSignal(ctx.signal, errorDelayMs);
        }
      }
    }
  };
}

const MAX_BACKFILL_PAGES = 100_000;

export function pollBackfill<TClient, TCursor, TPage, TItem>(
  config: PollBackfillConfig<TClient, TCursor, TPage, TItem>,
): (ctx: DefinedAdapterContext<TClient>, args: { since: Date }, emit: EmitFunc) => Promise<void> {
  return async (ctx, args, emit) => {
    const state = initialState<TClient, TCursor>(ctx);
    if (config.initialCursor) {
      state.cursor = await config.initialCursor({ ctx, connectionId: state.connectionId, since: args.since });
    }

    const seen = new Set<TCursor>();
    function rememberCursor(cursor: TCursor) {
      // Opaque mutable cursors have no generic value equality. The page limit still applies.
      if (typeof cursor === "object" || typeof cursor === "function") return;
      if (seen.has(cursor)) throw new Error("backfill cursor repeated");
      seen.add(cursor);
    }
    if (state.cursor != null) rememberCursor(state.cursor);

    for (let pages = 0; !ctx.signal.aborted; pages++) {
      if (pages >= MAX_BACKFILL_PAGES) {
        throw new Error(`backfill page limit reached (${MAX_BACKFILL_PAGES}) with more pages pending`);
      }
      const page = await config.poll({ ...state, since: args.since, signal: ctx.signal });
      // Keep this page private until its continuation is valid.
      const records: AdapterInboundRecord[] = [];
      const { itemCount } = await emitPage(config, state, page, (record) => records.push(record));
      const hasMore = config.hasMore
        ? await config.hasMore({ ...state, page, itemCount })
        : itemCount > 0;
      if (hasMore && (config.pageCursor || config.nextCursor)) {
        const cursor = state.cursor;
        if (cursor == null || (typeof cursor === "string" && !cursor.trim())) {
          throw new Error("missing backfill cursor");
        }
        rememberCursor(cursor);
      }
      for (const record of records) emit(record);
      if (!hasMore) {
        return;
      }
    }
  };
}

function initialState<TClient, TCursor>(ctx: DefinedAdapterContext<TClient>): PageState<TClient, TCursor> {
  const connectionId = ctx.connectionId?.trim();
  if (!connectionId) {
    throw new Error("connection id is required");
  }
  return { ctx, connectionId, cursor: undefined };
}
