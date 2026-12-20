import type { RuntimeBrowserClient } from "../runtime.ts";
import type { UiSettings } from "../storage.ts";
import type { SessionsListResult } from "../types.ts";
import { resolveConversationSessionKey } from "../conversation-session.ts";
import { toNumber } from "../format.ts";

export type SessionsState = {
  client: RuntimeBrowserClient | null;
  connected: boolean;
  sessionsLoading: boolean;
  sessionsResult: SessionsListResult | null;
  sessionsError: string | null;
  sessionsFilterActive: string;
  sessionsFilterLimit: string;
  sessionsIncludeGlobal: boolean;
  sessionsIncludeUnknown: boolean;
  conversationId?: string;
  sessionKey?: string;
  settings?: UiSettings;
  applySettings?: (next: UiSettings) => void;
};

export async function loadSessions(
  state: SessionsState,
  overrides?: {
    activeMinutes?: number;
    limit?: number;
    includeGlobal?: boolean;
    includeUnknown?: boolean;
  },
) {
  if (!state.client || !state.connected || state.sessionsLoading) {
    return;
  }
  state.sessionsLoading = true;
  state.sessionsError = null;
  try {
    const includeGlobal = overrides?.includeGlobal ?? state.sessionsIncludeGlobal;
    const includeUnknown = overrides?.includeUnknown ?? state.sessionsIncludeUnknown;
    const activeMinutes = overrides?.activeMinutes ?? toNumber(state.sessionsFilterActive, 0);
    const limit = overrides?.limit ?? toNumber(state.sessionsFilterLimit, 0);
    const res = await state.client.request<SessionsListResult | undefined>("agents.sessions.list", {
      includeGlobal,
      includeUnknown,
      ...(activeMinutes > 0 ? { activeMinutes } : {}),
      ...(limit > 0 ? { limit } : {}),
    });
    if (!res) {
      return;
    }
    state.sessionsResult = res;
    const sessions = res.sessions;
    if (!Array.isArray(sessions) || !sessions.length) {
      return;
    }

    const conversationId = state.conversationId?.trim() ?? "";
    const match = conversationId
      ? sessions.find((session) => session.conversationId === conversationId)
      : undefined;
    const current = state.sessionKey?.trim() ?? "";
    const expected = resolveConversationSessionKey(res, conversationId);
    const hasCurrent = current && sessions.some((session) => session.key === current);
    if (conversationId && !match) {
      state.sessionKey = "";
      return;
    }
    if (!match && hasCurrent && (!expected || current === expected)) {
      return;
    }

    const next = match ?? sessions.find((session) => session.conversationId?.trim()) ?? sessions[0];
    const key = next.key;
    state.sessionKey = key;
    if (!match && next.conversationId) {
      state.conversationId = next.conversationId;
    }
    const settings = state.settings;
    if (!settings || (match && settings.lastActiveSessionKey === key)) {
      return;
    }
    if (typeof state.applySettings === "function") {
      const updated = { ...settings };
      if (!match) {
        updated.conversationId = next.conversationId?.trim() || settings.conversationId;
      }
      updated.lastActiveSessionKey = key;
      state.applySettings(updated);
    } else {
      if (!match && next.conversationId) {
        settings.conversationId = next.conversationId;
      }
      settings.lastActiveSessionKey = key;
    }
  } catch (err) {
    state.sessionsError = String(err);
  } finally {
    state.sessionsLoading = false;
  }
}
