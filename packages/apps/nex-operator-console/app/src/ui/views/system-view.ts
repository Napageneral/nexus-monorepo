import type { ConfigProps } from "./config.ts";
import type { DebugProps } from "./debug.ts";
import type { LogsProps } from "./logs.ts";
import type { OverviewProps } from "./overview.ts";
import type { SessionsProps } from "./sessions.ts";
import type { UsageProps } from "./usage.ts";

export type SystemSubTab = "overview" | "sessions" | "config" | "logs" | "debug" | "usage";

export type SystemViewProps = {
  subTab: SystemSubTab;
  onSubTabChange: (sub: SystemSubTab) => void;
  overviewProps: OverviewProps;
  sessionsProps: SessionsProps;
  configProps: ConfigProps;
  logsProps: LogsProps;
  debugProps: DebugProps;
  usageProps: UsageProps;
};
