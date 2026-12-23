import { type DebugState, loadDebug } from "./controllers/debug.ts";
import { type LogsState, loadLogs } from "./controllers/logs.ts";

type PollingHost = {
  logsPollInterval: number | null;
  debugPollInterval: number | null;
  tab: string;
  systemSubTab?: "overview" | "config" | "logs" | "debug";
};

type PollInterval = "logsPollInterval" | "debugPollInterval";

function stopPolling(host: PollingHost, key: PollInterval) {
  if (host[key] != null) {
    clearInterval(host[key]);
    host[key] = null;
  }
}

export function startLogsPolling(host: PollingHost & LogsState) {
  host.logsPollInterval ??= window.setInterval(() => {
    if (host.tab === "system" && host.systemSubTab === "logs") {
      void loadLogs(host, { quiet: true });
    }
  }, 2000);
}

export function stopLogsPolling(host: PollingHost) {
  stopPolling(host, "logsPollInterval");
}

export function startDebugPolling(host: PollingHost & DebugState) {
  host.debugPollInterval ??= window.setInterval(() => {
    if (host.tab === "system" && host.systemSubTab === "debug") {
      void loadDebug(host);
    }
  }, 3000);
}

export function stopDebugPolling(host: PollingHost) {
  stopPolling(host, "debugPollInterval");
}
