export type RecordsAttachment = {
  id: string;
  filename?: string | null;
  mime_type?: string | null;
  size?: number | null;
  media_type?: string | null;
};

export type RecordsEntry = {
  id: string;
  record_id?: string | null;
  content?: string | null;
  content_type?: string | null;
  attachments?: RecordsAttachment[] | null;
  timestamp?: number | null;
  received_at?: number | null;
  platform?: string | null;
  sender_entity_id?: string | null;
  receiver_entity_id?: string | null;
  sender_contact_id?: string | null;
  receiver_contact_id?: string | null;
  container_kind?: string | null;
  container_id?: string | null;
  thread_id?: string | null;
  reply_to_id?: string | null;
  request_id?: string | null;
  metadata?: Record<string, unknown> | null;
};

export type RecordsSearchEntry = RecordsEntry;

export type RecordsChannelEntry = {
  id: string;
  platform?: string | null;
  connection_id?: string | null;
  container_id?: string | null;
  container_kind?: string | null;
  container_name?: string | null;
  thread_id?: string | null;
  thread_name?: string | null;
  created_at?: number | null;
  deleted_at?: number | null;
  metadata?: Record<string, unknown> | null;
};

export type RecordsState = {
  client: { request: <T>(method: string, params?: unknown) => Promise<T> } | null;
  connected: boolean;
  recordsLoading: boolean;
  recordsError: string | null;
  recordsItems: RecordsEntry[];
  recordsOffset: number;
  recordsLimit: number;
  recordsHasMore: boolean;
  recordsPlatformFilter: string;
  recordsChannelsLoading: boolean;
  recordsChannels: RecordsChannelEntry[];
  recordsSearchQuery: string;
  recordsSearchPlatform: string;
  recordsSearchLoading: boolean;
  recordsSearchResults: RecordsSearchEntry[] | null;
};

type RecordsLoad =
  | { flag: "recordsLoading"; offset: number }
  | { flag: "recordsChannelsLoading" }
  | { flag: "recordsSearchLoading" };

export function loadRecords(state: RecordsState, offset = state.recordsOffset): Promise<void> {
  return load(state, { flag: "recordsLoading", offset });
}

export function loadRecordChannels(state: RecordsState): Promise<void> {
  return load(state, { flag: "recordsChannelsLoading" });
}

export function searchRecords(state: RecordsState): Promise<void> {
  return load(state, { flag: "recordsSearchLoading" });
}

function platformFilter(value: string): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

async function load(state: RecordsState, task: RecordsLoad): Promise<void> {
  if (!state.client || !state.connected || state[task.flag]) {
    return;
  }
  const query = task.flag === "recordsSearchLoading" ? state.recordsSearchQuery.trim() : null;
  if (query === "") {
    state.recordsSearchResults = null;
    return;
  }

  state[task.flag] = true;
  state.recordsError = null;
  try {
    if (task.flag === "recordsChannelsLoading") {
      const response = await state.client.request<{ channels?: RecordsChannelEntry[] }>(
        "channels.list",
        { limit: 200, platform: platformFilter(state.recordsPlatformFilter) },
      );
      state.recordsChannels = Array.isArray(response.channels) ? response.channels : [];
    } else if (task.flag === "recordsSearchLoading") {
      const response = await state.client.request<{ records?: RecordsSearchEntry[] }>(
        "records.search",
        { query, limit: 50, platform: platformFilter(state.recordsSearchPlatform) },
      );
      state.recordsSearchResults = Array.isArray(response.records) ? response.records : [];
    } else {
      const limit = Math.max(1, state.recordsLimit);
      const response = await state.client.request<{ records?: RecordsEntry[] }>("records.list", {
        limit: limit + 1,
        offset: task.offset,
        platform: platformFilter(state.recordsPlatformFilter),
      });
      const records = Array.isArray(response.records) ? response.records : [];
      state.recordsHasMore = records.length > limit;
      state.recordsItems = records.slice(0, limit);
      state.recordsOffset = task.offset;
    }
  } catch (error) {
    state.recordsError = error instanceof Error ? error.message : String(error);
  } finally {
    state[task.flag] = false;
  }
}

export async function refreshRecordsSurface(state: RecordsState): Promise<void> {
  await Promise.all([loadRecords(state, 0), loadRecordChannels(state)]);
}
