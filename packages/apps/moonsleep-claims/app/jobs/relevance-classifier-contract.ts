export const INTERNAL_MOONSLEEP_CLAIMS_RELEVANCE_CLASSIFIER_JOB_ID =
  "jobdef_moonsleep_claims_relevance_classifier_v1";
export const INTERNAL_MOONSLEEP_CLAIMS_RELEVANCE_CLASSIFIER_JOB_NAME =
  "moonsleep.claims.gmail_relevance_classifier_v1";
export const INTERNAL_MOONSLEEP_CLAIMS_RELEVANCE_CLASSIFIER_SCRIPT_PATH =
  "internal://moonsleep-claims-relevance-classifier-v1";

export const MOONSLEEP_CLAIMS_RELEVANCE_PRODUCER_ID = "moonsleep.claims.gmail_relevance_classifier";
export const MOONSLEEP_CLAIMS_RELEVANCE_PROMPT_VERSION = "2026-08-11.2";
export const MOONSLEEP_CLAIMS_RELEVANCE_DECISION_VERSION = "2026-08-11.2";
export const MOONSLEEP_CLAIMS_RELEVANCE_PRODUCER_VERSION = `${MOONSLEEP_CLAIMS_RELEVANCE_DECISION_VERSION}.${MOONSLEEP_CLAIMS_RELEVANCE_PROMPT_VERSION}`;
export const MOONSLEEP_CLAIMS_RELEVANCE_MODEL = "gpt-5.6-luna";

export const MOONSLEEP_CLAIMS_RELEVANCE_VALUES = [
  "candidate",
  "not_relevant",
  "uncertain",
] as const;

export type MoonSleepClaimsRelevance = (typeof MOONSLEEP_CLAIMS_RELEVANCE_VALUES)[number];
