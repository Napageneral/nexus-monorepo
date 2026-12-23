export const CRON_CHANNEL_LAST = "last";

export type ScheduleFormState = {
  name: string;
  jobDefinitionId: string;
  enabled: boolean;
  expression: string;
  timezone: string;
  activeFrom: string;
  activeUntil: string;
};
