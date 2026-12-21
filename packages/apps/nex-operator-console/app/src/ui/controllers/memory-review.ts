import type { RuntimeBrowserClient } from "../runtime.ts";
import type {
  MemoryReviewEpisode,
  MemoryReviewEpisodeDetail,
  MemoryReviewEpisodeOutputs,
  MemoryReviewEntityDetail,
  MemoryReviewFactDetail,
  MemoryReviewObservationDetail,
  MemoryReviewQualityBucket,
  MemoryReviewQualityItemsResult,
  MemoryReviewQualitySummary,
  MemoryReviewRun,
  MemoryReviewSearchResult,
  MemoryReviewSearchType,
} from "../types.ts";

export type MemoryReviewState = {
  client: RuntimeBrowserClient | null;
  connected: boolean;
  memoryLoading: boolean;
  memoryError: string | null;
  memoryRuns: MemoryReviewRun[];
  memorySelectedRunId: string | null;
  memoryEpisodesLoading: boolean;
  memoryEpisodes: MemoryReviewEpisode[];
  memorySelectedEpisodeId: string | null;
  memoryInspectorLoading: boolean;
  memoryEpisodeDetail: MemoryReviewEpisodeDetail | null;
  memoryEpisodeOutputs: MemoryReviewEpisodeOutputs | null;
  memorySearchQuery: string;
  memorySearchType: MemoryReviewSearchType;
  memorySearchLoading: boolean;
  memorySearchResult: MemoryReviewSearchResult | null;
  memoryQualityScope: "run" | "global";
  memoryQualityLoading: boolean;
  memoryQualitySummary: MemoryReviewQualitySummary | null;
  memoryQualityBucket: MemoryReviewQualityBucket;
  memoryQualityItemsLoading: boolean;
  memoryQualityItems: MemoryReviewQualityItemsResult | null;
  memoryQualityItemsOffset: number;
  memoryDetailLoading: boolean;
  memoryDetailKind: "entity" | "fact" | "observation" | null;
  memoryDetailEntity: MemoryReviewEntityDetail | null;
  memoryDetailFact: MemoryReviewFactDetail | null;
  memoryDetailObservation: MemoryReviewObservationDetail | null;
};

type RunsListResponse = {
  runs?: MemoryReviewRun[];
};

type RunEpisodesResponse = {
  run?: MemoryReviewRun;
  episodes?: MemoryReviewEpisode[];
};

type MemoryUrlState = {
  runId: string | null;
  episodeId: string | null;
  scope: "run" | "global" | null;
  bucket: MemoryReviewQualityBucket | null;
  detailKind: "entity" | "fact" | "observation" | null;
  detailId: string | null;
};

function parseMemoryBucket(value: string | null): MemoryReviewQualityBucket | null {
  if (
    value === "unconsolidated_facts" ||
    value === "facts_missing_source_episode_id" ||
    value === "facts_without_entities" ||
    value === "entities_unknown_or_identifier_like" ||
    value === "stale_observations_recently_touched" ||
    value === "episodes_failed"
  ) {
    return value;
  }
  return null;
}

function parseMemoryDetailKind(value: string | null): "entity" | "fact" | "observation" | null {
  return value === "entity" || value === "fact" || value === "observation" ? value : null;
}

function readMemoryUrlState(): MemoryUrlState {
  const params = typeof window === "undefined"
    ? new URLSearchParams()
    : new URL(window.location.href).searchParams;
  const scopeRaw = params.get("memory_scope");
  const scope = scopeRaw === "run" || scopeRaw === "global" ? scopeRaw : null;
  return {
    runId: params.get("memory_run"),
    episodeId: params.get("memory_episode"),
    scope,
    bucket: parseMemoryBucket(params.get("memory_bucket")),
    detailKind: parseMemoryDetailKind(params.get("memory_detail_kind")),
    detailId: params.get("memory_detail_id"),
  };
}

function writeMemoryUrlPatch(patch: Partial<MemoryUrlState>) {
  if (typeof window === "undefined") {
    return;
  }
  const url = new URL(window.location.href);
  // Home also preloads Memory. Only the Memory library owns these URL keys.
  if (!/\/memory\/?$/.test(url.pathname) || url.searchParams.get("memory_tab") === "review") return;
  const apply = (field: keyof MemoryUrlState, key: string) => {
    if (!(field in patch)) {
      return;
    }
    const value = patch[field];
    if (value) {
      url.searchParams.set(key, value);
    } else {
      url.searchParams.delete(key);
    }
  };
  apply("runId", "memory_run");
  apply("episodeId", "memory_episode");
  apply("scope", "memory_scope");
  apply("bucket", "memory_bucket");
  apply("detailKind", "memory_detail_kind");
  apply("detailId", "memory_detail_id");
  window.history.replaceState(window.history.state, "", url.toString());
}

function resolveQualityRunId(state: MemoryReviewState): string | null {
  if (state.memoryQualityScope !== "run") {
    return null;
  }
  return state.memorySelectedRunId;
}

function normalizeRuns(response: RunsListResponse | undefined): MemoryReviewRun[] {
  return Array.isArray(response?.runs) ? response.runs : [];
}

function normalizeEpisodes(response: RunEpisodesResponse | undefined): MemoryReviewEpisode[] {
  return Array.isArray(response?.episodes) ? response.episodes : [];
}

function clearMemoryDetail(state: MemoryReviewState) {
  state.memoryDetailKind = null;
  state.memoryDetailEntity = null;
  state.memoryDetailFact = null;
  state.memoryDetailObservation = null;
  writeMemoryUrlPatch({ detailKind: null, detailId: null });
}

type Loading = Extract<keyof MemoryReviewState, `memory${string}Loading`>;
const active = new WeakMap<MemoryReviewState, Partial<Record<Loading, symbol>>>();

function memoryRoute() {
  if (typeof window === "undefined") return "";
  const url = new URL(window.location.href);
  return [url.pathname, url.hash, url.searchParams.get("memory_tab")].join("|");
}

const runChildren: Loading[] = [
  "memoryInspectorLoading", "memoryQualityLoading", "memoryQualityItemsLoading", "memoryDetailLoading",
];

function beginRead(state: MemoryReviewState, flag: Loading, invalidate: Loading[] = []) {
  const reads = active.get(state) ?? {};
  active.set(state, reads);
  for (const child of invalidate) {
    delete reads[child];
    state[child] = false;
  }
  const client = state.client;
  const route = memoryRoute();
  const revision = Symbol();
  reads[flag] = revision;
  state[flag] = true;
  state.memoryError = null;
  return {
    current: () => reads[flag] === revision && state.client === client &&
      state.connected && route === memoryRoute(),
    finish: () => {
      if (reads[flag] === revision) state[flag] = false;
    },
  };
}

export async function loadMemoryRuns(
  state: MemoryReviewState,
  opts?: { keepSelection?: boolean; runId?: string | null },
) {
  if (!state.client || !state.connected) {
    return;
  }
  const read = beginRead(state, "memoryLoading", ["memoryEpisodesLoading", ...runChildren]);
  try {
    const urlState = readMemoryUrlState();
    if (urlState.scope) {
      state.memoryQualityScope = urlState.scope;
    }
    if (urlState.bucket) {
      state.memoryQualityBucket = urlState.bucket;
      state.memoryQualityItemsOffset = 0;
    }
    const response = await state.client.request<RunsListResponse>("memory.review.runs.list", {
      limit: 200,
    });
    if (!read.current()) return;
    const runs = normalizeRuns(response);
    state.memoryRuns = runs;

    const requestedRunId = opts?.runId ?? state.memorySelectedRunId ?? urlState.runId;
    const nextRunId =
      requestedRunId && runs.some((run) => run.id === requestedRunId)
        ? requestedRunId
        : (runs[0]?.id ?? null);
    state.memorySelectedRunId = nextRunId;
    const current = () => read.current() && state.memorySelectedRunId === nextRunId;
    if (nextRunId) {
      await readEpisodes(state, nextRunId, {
        keepEpisodeSelection: opts?.keepSelection === true,
        reloadQuality: false,
      }, true);
    } else {
      state.memoryQualitySummary = null;
      state.memoryQualityItems = null;
      state.memoryEpisodes = [];
      state.memorySelectedEpisodeId = null;
      state.memoryEpisodeDetail = null;
      state.memoryEpisodeOutputs = null;
      clearMemoryDetail(state);
    }
    if (!current()) return;
    if (!nextRunId) writeMemoryUrlPatch({ runId: null, episodeId: null });
    await loadMemoryQualitySummary(state, { loadItems: true });
    if (!current()) return;
    await runMemorySearch(state);
    if (!current()) return;

    if (urlState.detailKind && urlState.detailId) {
      const previousError = state.memoryError;
      await loadMemoryDetail(state, urlState.detailKind, urlState.detailId);
      if (current() && state.memoryError && /not found/i.test(state.memoryError)) {
        state.memoryError = previousError;
        clearMemoryDetail(state);
      }
    }
  } catch (error) {
    if (read.current()) state.memoryError = String(error);
  } finally {
    read.finish();
  }
}

type EpisodeOptions = { keepEpisodeSelection?: boolean; episodeId?: string | null; reloadQuality?: boolean };

export function loadMemoryRunEpisodes(state: MemoryReviewState, runId: string, opts?: EpisodeOptions) {
  return readEpisodes(state, runId, opts, false);
}

async function readEpisodes(
  state: MemoryReviewState,
  runId: string,
  opts: EpisodeOptions | undefined,
  fromList: boolean,
) {
  if (!state.client || !state.connected) return;
  // Direct selection supersedes the list refresh, including A → B → A.
  const read = beginRead(state, "memoryEpisodesLoading",
    fromList ? runChildren : ["memoryLoading", ...runChildren]);
  state.memorySelectedRunId = runId || null;
  const previous = state.memorySelectedEpisodeId ?? readMemoryUrlState().episodeId;
  state.memoryEpisodes = [];
  state.memorySelectedEpisodeId = null;
  state.memoryEpisodeDetail = null;
  state.memoryEpisodeOutputs = null;
  state.memoryQualitySummary = null;
  state.memoryQualityItems = null;
  if (!fromList) clearMemoryDetail(state);
  writeMemoryUrlPatch({ runId, episodeId: null });
  if (!runId) {
    read.finish();
    return;
  }
  try {
    const response = await state.client.request<RunEpisodesResponse>(
      "memory.review.run.episodes.list",
      { run_id: runId },
    );
    if (!read.current()) return;
    const episodes = normalizeEpisodes(response);
    state.memoryEpisodes = episodes;

    const requestedEpisodeId = opts?.episodeId ?? previous;
    const nextEpisodeId =
      opts?.keepEpisodeSelection &&
      requestedEpisodeId &&
      episodes.some((episode) => episode.id === requestedEpisodeId)
        ? requestedEpisodeId
        : (episodes[0]?.id ?? null);
    state.memorySelectedEpisodeId = nextEpisodeId;
    await Promise.all([
      nextEpisodeId && loadMemoryEpisodeInspector(state, nextEpisodeId),
      opts?.reloadQuality !== false && loadMemoryQualitySummary(state, { loadItems: true }),
    ]);
  } catch (error) {
    if (read.current()) state.memoryError = String(error);
  } finally {
    read.finish();
  }
}

export async function loadMemoryEpisodeInspector(state: MemoryReviewState, episodeId: string) {
  if (!state.client || !state.connected) {
    return;
  }
  const read = beginRead(state, "memoryInspectorLoading");
  state.memorySelectedEpisodeId = episodeId || null;
  state.memoryEpisodeDetail = null;
  state.memoryEpisodeOutputs = null;
  writeMemoryUrlPatch({ episodeId });
  if (!episodeId) {
    read.finish();
    return;
  }
  try {
    const [detail, outputs] = await Promise.all([
      state.client.request<MemoryReviewEpisodeDetail>("memory.review.episode.get", {
        episode_id: episodeId,
      }),
      state.client.request<MemoryReviewEpisodeOutputs>("memory.review.episode.outputs.get", {
        episode_id: episodeId,
      }),
    ]);
    if (!read.current()) return;
    state.memoryEpisodeDetail = detail ?? null;
    state.memoryEpisodeOutputs = outputs ?? null;
  } catch (error) {
    if (read.current()) state.memoryError = String(error);
  } finally {
    read.finish();
  }
}

export async function loadMemoryQualitySummary(
  state: MemoryReviewState,
  opts?: { runId?: string | null; loadItems?: boolean },
) {
  if (!state.client || !state.connected) {
    return;
  }
  const read = beginRead(state, "memoryQualityLoading", ["memoryQualityItemsLoading"]);
  try {
    const runId = opts?.runId ?? resolveQualityRunId(state);
    const response = await state.client.request<MemoryReviewQualitySummary>(
      "memory.review.quality.summary",
      { run_id: runId ?? undefined },
    );
    if (!read.current()) return;
    state.memoryQualitySummary = response ?? null;
    writeMemoryUrlPatch({ scope: state.memoryQualityScope });
    if (opts?.loadItems !== false) {
      await loadMemoryQualityItems(state, state.memoryQualityBucket, {
        runId,
        offset: state.memoryQualityItemsOffset,
      });
    }
  } catch (error) {
    if (read.current()) state.memoryError = String(error);
  } finally {
    read.finish();
  }
}

export async function loadMemoryQualityItems(
  state: MemoryReviewState,
  bucket = state.memoryQualityBucket,
  opts?: { runId?: string | null; offset?: number },
) {
  if (!state.client || !state.connected) {
    return;
  }
  const read = beginRead(state, "memoryQualityItemsLoading");
  try {
    const runId = opts?.runId ?? resolveQualityRunId(state);
    const offset =
      typeof opts?.offset === "number" && Number.isFinite(opts.offset) && opts.offset >= 0
        ? Math.trunc(opts.offset)
        : 0;
    const response = await state.client.request<MemoryReviewQualityItemsResult>(
      "memory.review.quality.items.list",
      {
        bucket,
        run_id: runId ?? undefined,
        limit: 100,
        offset,
      },
    );
    if (!read.current()) return;
    state.memoryQualityBucket = bucket;
    state.memoryQualityItems = response ?? null;
    state.memoryQualityItemsOffset = response?.offset ?? offset;
    writeMemoryUrlPatch({ bucket });
  } catch (error) {
    if (read.current()) state.memoryError = String(error);
  } finally {
    read.finish();
  }
}

export async function runMemorySearch(state: MemoryReviewState) {
  if (!state.client || !state.connected) {
    return;
  }
  const read = beginRead(state, "memorySearchLoading");
  try {
    const query = state.memorySearchQuery.trim();
    const response = await state.client.request<MemoryReviewSearchResult>("memory.review.search", {
      query,
      type: state.memorySearchType,
      limit: 50,
    });
    if (!read.current()) return;
    state.memorySearchResult = response ?? null;
  } catch (error) {
    if (read.current()) state.memoryError = String(error);
  } finally {
    read.finish();
  }
}

export function loadMemoryEntityDetail(state: MemoryReviewState, entityId: string) {
  return loadMemoryDetail(state, "entity", entityId);
}

export function loadMemoryFactDetail(state: MemoryReviewState, factId: string) {
  return loadMemoryDetail(state, "fact", factId);
}

export function loadMemoryObservationDetail(state: MemoryReviewState, observationId: string) {
  return loadMemoryDetail(state, "observation", observationId);
}

async function loadMemoryDetail(
  state: MemoryReviewState,
  detail: "entity" | "fact" | "observation",
  id: string,
) {
  if (!state.client || !state.connected || !id) {
    return;
  }
  const read = beginRead(state, "memoryDetailLoading");
  try {
    if (detail === "entity") {
      const response = await state.client.request<MemoryReviewEntityDetail>(
        "memory.review.entity.get",
        { entity_id: id },
      );
      if (!read.current()) return;
      state.memoryDetailKind = detail;
      state.memoryDetailEntity = response ?? null;
      state.memoryDetailFact = null;
      state.memoryDetailObservation = null;
    } else if (detail === "fact") {
      const response = await state.client.request<MemoryReviewFactDetail>("memory.review.fact.get", {
        fact_id: id,
      });
      if (!read.current()) return;
      state.memoryDetailKind = detail;
      state.memoryDetailFact = response ?? null;
      state.memoryDetailEntity = null;
      state.memoryDetailObservation = null;
    } else {
      const response = await state.client.request<MemoryReviewObservationDetail>(
        "memory.review.observation.get",
        { observation_id: id },
      );
      if (!read.current()) return;
      state.memoryDetailKind = detail;
      state.memoryDetailObservation = response ?? null;
      state.memoryDetailEntity = null;
      state.memoryDetailFact = null;
    }
    writeMemoryUrlPatch({ detailKind: detail, detailId: id });
  } catch (error) {
    if (read.current()) state.memoryError = String(error);
  } finally {
    read.finish();
  }
}
