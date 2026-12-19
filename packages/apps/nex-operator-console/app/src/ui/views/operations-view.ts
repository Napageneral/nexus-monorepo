import type { AutomationsViewProps } from "./automations-view.ts";

export type OperationsSubTab = "overview" | "schedules";

export type OperationsViewProps = {
  subTab: OperationsSubTab;
  onSubTabChange: (sub: OperationsSubTab) => void;
  automationsProps: AutomationsViewProps;
};
