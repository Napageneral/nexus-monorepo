import type { NexusApp } from "./app.ts";
import type { NostrProfile } from "./types.ts";
import {
  loadChannels,
  logoutWhatsApp,
  startWhatsAppLogin,
  waitWhatsAppLogin,
} from "./controllers/channels.ts";
import { loadConfig, saveConfig } from "./controllers/config.ts";
import { createNostrProfileFormState } from "./views/channels.nostr-profile-form.ts";

export async function handleWhatsAppStart(host: NexusApp, force: boolean) {
  await startWhatsAppLogin(host, force);
  await loadChannels(host, true);
}

export async function handleWhatsAppWait(host: NexusApp) {
  await waitWhatsAppLogin(host);
  await loadChannels(host, true);
}

export async function handleWhatsAppLogout(host: NexusApp) {
  await logoutWhatsApp(host);
  await loadChannels(host, true);
}

export async function handleChannelConfigSave(host: NexusApp) {
  if (await saveConfig(host)) {
    await loadChannels(host, true);
  }
}

export async function handleChannelConfigReload(host: NexusApp) {
  await loadConfig(host);
  await loadChannels(host, true);
}

function parseValidationErrors(details: unknown): Record<string, string> {
  if (!Array.isArray(details)) {
    return {};
  }
  const errors: Record<string, string> = {};
  for (const entry of details) {
    if (typeof entry !== "string") {
      continue;
    }
    const [rawField, ...rest] = entry.split(":");
    if (!rawField || rest.length === 0) {
      continue;
    }
    const field = rawField.trim();
    const message = rest.join(":").trim();
    if (field && message) {
      errors[field] = message;
    }
  }
  return errors;
}

function resolveNostrAccountId(host: NexusApp): string {
  return host.nostrProfileAccountId ?? host.channelsSnapshot?.channelAccounts?.nostr?.[0]?.accountId ?? "default";
}

function buildNostrProfileUrl(accountId: string, suffix = ""): string {
  return `/api/channels/nostr/${encodeURIComponent(accountId)}/profile${suffix}`;
}

const profileRequests = new WeakMap<NexusApp, AbortController>();

export function handleNostrProfileEdit(
  host: NexusApp,
  accountId: string,
  profile: NostrProfile | null,
) {
  profileRequests.get(host)?.abort();
  host.nostrProfileAccountId = accountId;
  host.nostrProfileFormState = createNostrProfileFormState(profile ?? undefined);
}

export function handleNostrProfileCancel(host: NexusApp) {
  profileRequests.get(host)?.abort();
  host.nostrProfileFormState = null;
  host.nostrProfileAccountId = null;
}

export function handleNostrProfileFieldChange(
  host: NexusApp,
  field: keyof NostrProfile,
  value: string,
) {
  const state = host.nostrProfileFormState;
  if (!state) {
    return;
  }
  host.nostrProfileFormState = {
    ...state,
    values: {
      ...state.values,
      [field]: value,
    },
    fieldErrors: {
      ...state.fieldErrors,
      [field]: "",
    },
  };
}

export function handleNostrProfileToggleAdvanced(host: NexusApp) {
  const state = host.nostrProfileFormState;
  if (!state) {
    return;
  }
  host.nostrProfileFormState = {
    ...state,
    showAdvanced: !state.showAdvanced,
  };
}

export function handleNostrProfileSave(host: NexusApp) {
  return submitNostrProfile(host, "saving");
}

export function handleNostrProfileImport(host: NexusApp) {
  return submitNostrProfile(host, "importing");
}

async function submitNostrProfile(host: NexusApp, busy: "saving" | "importing") {
  const state = host.nostrProfileFormState;
  if (!state || state.saving || state.importing) {
    return;
  }
  const request = new AbortController();
  profileRequests.set(host, request);
  const accountId = resolveNostrAccountId(host);
  const saving = busy === "saving";
  const failure = saving ? "Profile update failed" : "Profile import failed";

  host.nostrProfileFormState = {
    ...state,
    [busy]: true,
    error: null,
    success: null,
    ...(saving ? { fieldErrors: {} } : {}),
  };

  try {
    const response = await fetch(buildNostrProfileUrl(accountId, saving ? "" : "/import"), {
      signal: request.signal,
      method: saving ? "PUT" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(saving ? state.values : { autoMerge: true }),
    });
    const data = (await response.json().catch(() => null)) as {
      ok?: boolean;
      error?: string;
      details?: unknown;
      persisted?: boolean;
      imported?: NostrProfile;
      merged?: NostrProfile;
      saved?: boolean;
    } | null;

    const current = host.nostrProfileFormState;
    if (request.signal.aborted || !current) return;
    if (!response.ok || data?.ok === false || !data) {
      host.nostrProfileFormState = {
        ...current,
        error: data?.error ?? `${failure} (${response.status})`,
        ...(saving ? { fieldErrors: parseValidationErrors(data?.details) } : {}),
      };
      return;
    }

    if (saving) {
      host.nostrProfileFormState = data.persisted
        ? { ...current, success: "Profile published to relays.", original: { ...state.values } }
        : { ...current, error: "Profile publish failed on all relays." };
      if (!data.persisted) return;
    } else {
      // Never replace a draft that changed while the relay was responding.
      if (current.values !== state.values) {
        host.nostrProfileFormState = { ...current, error: "Profile changed during import. Review your edits." };
        return;
      }
      const values = { ...current.values, ...(data.merged ?? data.imported) };
      host.nostrProfileFormState = {
        ...current,
        values,
        success: data.saved
          ? "Profile imported from relays. Review and publish."
          : "Profile imported. Review and publish.",
        showAdvanced: current.showAdvanced || Boolean(values.banner || values.website || values.nip05 || values.lud16),
      };
      if (!data.saved) return;
    }
  } catch (err) {
    if (!request.signal.aborted && host.nostrProfileFormState) {
      host.nostrProfileFormState = { ...host.nostrProfileFormState, error: `${failure}: ${String(err)}` };
    }
    return;
  } finally {
    if (profileRequests.get(host) === request) {
      profileRequests.delete(host);
      if (!request.signal.aborted && host.nostrProfileFormState) {
        host.nostrProfileFormState = { ...host.nostrProfileFormState, [busy]: false };
      }
    }
  }
  await loadChannels(host, true);
}
