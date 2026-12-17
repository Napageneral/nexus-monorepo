/** Our own mail domains: a sender here is never a counterparty. */
export const MOONSLEEP_INTERNAL_MAIL_DOMAINS = ["moonsleep.co", "intent-systems.com"] as const;
export function isMoonSleepInternalEmail(email: string | null): boolean {
  const domain = (email ?? "").toLowerCase().split("@")[1] ?? "";
  return MOONSLEEP_INTERNAL_MAIL_DOMAINS.some(
    (ours) => domain === ours || domain.endsWith(`.${ours}`),
  );
}

/** The state facet's attribute contract: every value the roundup page and the Situation read. */
export const MOONSLEEP_LOOP_STATE_ATTRIBUTES: ReadonlyArray<{
  property_id: string;
  value_type: "string" | "number" | "boolean";
  required: boolean;
}> = [
  { property_id: "counterparty_class", value_type: "string", required: true },
  { property_id: "counterparty_email", value_type: "string", required: true },
  {
    property_id: "counterparty_entity_id",
    value_type: "string",
    required: true,
  },
  { property_id: "subject", value_type: "string", required: true },
  { property_id: "ball", value_type: "string", required: true },
  { property_id: "state", value_type: "string", required: true },
  { property_id: "opened_at", value_type: "number", required: true },
  { property_id: "last_event_at", value_type: "number", required: true },
  { property_id: "last_event_record_id", value_type: "string", required: true },
  { property_id: "last_inbound_at", value_type: "number", required: false },
  { property_id: "last_outbound_at", value_type: "number", required: false },
  { property_id: "inbound_count", value_type: "number", required: true },
  { property_id: "outbound_count", value_type: "number", required: true },
  { property_id: "mailboxes_json", value_type: "string", required: true },
  { property_id: "thread_ids_json", value_type: "string", required: true },
  {
    property_id: "event_record_ids_json",
    value_type: "string",
    required: true,
  },
  { property_id: "order_refs_json", value_type: "string", required: true },
  { property_id: "hold_refs_json", value_type: "string", required: true },
  { property_id: "last_triage", value_type: "string", required: false },
  { property_id: "last_triage_raw", value_type: "string", required: false },
  {
    property_id: "last_investigation_run_id",
    value_type: "string",
    required: false,
  },
  { property_id: "waiting_since", value_type: "number", required: false },
  { property_id: "policy_version", value_type: "string", required: true },
];
