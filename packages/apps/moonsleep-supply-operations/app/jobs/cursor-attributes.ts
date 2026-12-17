export const MOONSLEEP_INPUT_CURSOR_ATTRIBUTES: ReadonlyArray<{
  property_id: string;
  value_type: "string" | "number" | "boolean";
  required: boolean;
}> = [
  { property_id: "input", value_type: "string", required: true },
  { property_id: "cursor_json", value_type: "string", required: true },
  { property_id: "digest", value_type: "string", required: false },
  { property_id: "summary_json", value_type: "string", required: true },
  { property_id: "updated_at", value_type: "number", required: true },
  { property_id: "policy_version", value_type: "string", required: true },
];
