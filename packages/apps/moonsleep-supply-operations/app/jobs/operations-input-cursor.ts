import type { LoopStateAttribute } from "./operations-loops-contract.js";

/**
 * Cursor and digest state of one polled input, kept as a facet on the agent's loop actor Entity:
 * the scan sequence a record poll resumes from, the rotation cursor of a watch, the digest a table
 * poll compares against, the event-time floor that keeps a first run from backfilling history.
 * Shared by every operations agent; the facet definition and its ids come from the agent's inputs
 * profile, so two agents never share a cursor even on the same input name.
 */
export type OperationsInputsProfile = {
  policyVersion: string;
  /** The facet domain scope and owner package (the agent's, as on its loop profile). */
  domainScope: string;
  ownerPackage: string;
  cursorFacet: {
    id: string;
    version: number;
    slot: string;
    name: string;
    attributes: ReadonlyArray<LoopStateAttribute>;
  };
  cursorAttachmentId: (actorEntityId: string, input: string) => string;
};
