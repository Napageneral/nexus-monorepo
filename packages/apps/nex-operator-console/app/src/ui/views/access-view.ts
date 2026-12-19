import type { ApprovalsProps } from "./approvals.ts";

export type AccessSubTab = "requests" | "credentials";

export type AccessViewProps = {
  subTab: AccessSubTab;
  onSubTabChange: (sub: AccessSubTab) => void;
  approvalsProps: ApprovalsProps;
};
