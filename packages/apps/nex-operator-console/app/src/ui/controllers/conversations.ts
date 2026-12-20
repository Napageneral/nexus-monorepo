import type { RuntimeBrowserClient } from "../runtime.ts";
import type { UiSettings } from "../storage.ts";
import type { ConversationsListResult } from "../types.ts";

export type ConversationsState = {
  client: RuntimeBrowserClient | null;
  connected: boolean;
  conversationsLoading: boolean;
  conversationsResult: ConversationsListResult | null;
  conversationsError: string | null;
  conversationId: string;
  sessionKey?: string;
  settings?: UiSettings;
  applySettings?: (next: UiSettings) => void;
};

function applyConversationSelection(state: ConversationsState, conversationId: string) {
  state.conversationId = conversationId;
  if ("sessionKey" in state) {
    state.sessionKey = "";
  }
  if (!state.settings) {
    return;
  }
  if (typeof state.applySettings === "function") {
    state.applySettings({ ...state.settings, conversationId });
  } else {
    state.settings.conversationId = conversationId;
  }
}

export async function loadConversations(state: ConversationsState, limit = 200) {
  if (!state.client || !state.connected || state.conversationsLoading) {
    return;
  }
  state.conversationsLoading = true;
  state.conversationsError = null;
  try {
    const result = await state.client.request<ConversationsListResult>("agents.conversations.list", { limit });
    const conversations = Array.isArray(result.conversations) ? result.conversations : [];
    state.conversationsResult = { conversations };
    const current = conversations.length ? state.conversationId.trim() : "";
    if (!current || !conversations.some((entry) => entry.id === current)) {
      applyConversationSelection(state, conversations.length ? conversations[0].id : "");
    }
  } catch (error) {
    state.conversationsError = String(error);
  } finally {
    state.conversationsLoading = false;
  }
}
