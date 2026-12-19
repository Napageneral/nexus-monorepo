import type { ScheduleProps } from "./schedules.ts";

export type AutomationsSubTab = "schedule" | "automations";

export type AutomationsViewProps = {
  subTab: AutomationsSubTab;
  onSubTabChange: (sub: AutomationsSubTab) => void;
  scheduleProps: ScheduleProps;
};
