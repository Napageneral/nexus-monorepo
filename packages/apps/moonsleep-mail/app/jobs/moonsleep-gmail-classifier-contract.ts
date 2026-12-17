export const INTERNAL_MOONSLEEP_GMAIL_CLASSIFIER_JOB_ID = "jobdef_moonsleep_gmail_classifier_v1";
export const INTERNAL_MOONSLEEP_GMAIL_CLASSIFIER_JOB_NAME =
  "moonsleep.communications.gmail_classifier_v1";
export const MOONSLEEP_GMAIL_CLASSIFIER_PRODUCER_ID = "moonsleep.communications.gmail_classifier";
export const MOONSLEEP_GMAIL_CLASSIFIER_PROMPT_VERSION = "2026-07-22.2";
export const MOONSLEEP_GMAIL_CLASSIFIER_TAXONOMY_VERSION = "2026-07-22.1";
export const MOONSLEEP_GMAIL_CLASSIFIER_SOURCE_GATE_VERSION = "2026-07-23.2";
export const MOONSLEEP_GMAIL_CLASSIFIER_PRODUCER_VERSION = `${MOONSLEEP_GMAIL_CLASSIFIER_TAXONOMY_VERSION}.${MOONSLEEP_GMAIL_CLASSIFIER_PROMPT_VERSION}`;
export const MOONSLEEP_GMAIL_CLASSIFIER_MODEL = "gpt-5.6-luna";

export const MOONSLEEP_COMMUNICATION_TAGS = [
  "relationship:customer_support",
  "relationship:prospective_customer",
  "relationship:vendor_factory",
  "relationship:creator_collaboration",
  "relationship:press_media",
  "relationship:accounting_finance",
  "relationship:legal_compliance",
  "relationship:internal_operations",
  "relationship:automated_notification",
  "relationship:spam_irrelevant",
  "issue:shipping_eta",
  "issue:order_status",
  "issue:address_change",
  "issue:damaged_item",
  "issue:replacement",
  "issue:return_refund",
  "issue:cancellation",
  "issue:discount_promotion",
  "issue:product_question",
  "issue:billing_payment",
  "issue:general_support",
] as const;

export type MoonSleepCommunicationTag = (typeof MOONSLEEP_COMMUNICATION_TAGS)[number];
