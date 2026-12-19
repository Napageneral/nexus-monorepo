import type { InstalledApp, InstalledAppMethod } from "../controllers/apps.ts";
import type { IngressCredential } from "../controllers/ingress-credentials.ts";
import type { IntegrationsProps } from "./integrations.ts";

export type AdaptersSubTab = "overview" | "connect";

export type AdaptersViewProps = {
  subTab: AdaptersSubTab;
  onSubTabChange: (sub: AdaptersSubTab) => void;
  integrationsProps: IntegrationsProps;
  credentialsLoading: boolean;
  credentialsError: string | null;
  ingressCredentials: IngressCredential[];
  appsLoading: boolean;
  appsError: string | null;
  installedApps: InstalledApp[];
  selectedAppId: string;
  appMethodsLoading: boolean;
  appMethodsError: string | null;
  appMethods: InstalledAppMethod[];
  onSelectApp: (id: string) => void;
};
