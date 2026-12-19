import type {
  IdentityChannel,
  IdentityContact,
  IdentityGroup,
  IdentityMergeCandidate,
  IdentityPolicy,
} from "../controllers/identity.ts";
import type { AccessViewProps } from "./access-view.ts";
import type { DirectoryProps } from "./directory.ts";

export type IdentitySubTab =
  | "entities"
  | "contacts"
  | "channels"
  | "groups"
  | "policies"
  | "merges"
  | "access";

export type IdentityViewProps = {
  subTab: IdentitySubTab;
  onSubTabChange: (sub: IdentitySubTab) => void;
  identityLoading: boolean;
  identityError: string | null;
  mergeBusyId: string | null;
  contacts: IdentityContact[];
  channels: IdentityChannel[];
  groups: IdentityGroup[];
  policies: IdentityPolicy[];
  mergeCandidates: IdentityMergeCandidate[];
  onOpenEntity: (entityId: string) => void;
  onResolveMerge: (id: string, status: "approved" | "rejected") => void;
  directoryProps: DirectoryProps;
  accessProps: AccessViewProps;
};
