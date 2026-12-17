export interface AcceptedObservationBasis {
  basis_type: "accepted_observation";
  observation_id: string;
  commit_receipt_id: string;
  commit_receipt_sha256: string;
}

export interface GovernedConfigurationBasis {
  basis_type: "governed_configuration";
  actor_entity_id: string;
  policy_ref: string;
  reason: string;
  configuration_receipt_id: string;
  configuration_receipt_sha256: string;
}

export interface CreateFacetAttachmentInput {
  id?: string;
  facet_definition_id: string;
  definition_version: number;
  subject_class: string;
  subject_id: string;
  domain_scope: string;
  attachment_slot: string;
  instance_key?: string | null;
  effective_from: number;
  values: Record<string, unknown>;
  observation_refs: string[];
  basis: AcceptedObservationBasis | GovernedConfigurationBasis;
  idempotency_key: string;
}
