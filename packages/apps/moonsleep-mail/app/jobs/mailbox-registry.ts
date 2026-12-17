import { canonicalJson, sha256 } from "./mail-evidence.js";

// Historical communication-truth scopes. The classifier's address policy and
// Casey handoff rules are independent. No version is selected or seeded here.
const actionable = ["tyler@intent-systems.com", "tyler@moonsleep.co"];

function registry(registry_version: string, registry_sha256: string, context: string[]) {
  const members = [
    ...context.map((mailbox_address) => ({ mailbox_address, mailbox_role: "context" })),
    ...actionable.map((mailbox_address) => ({ mailbox_address, mailbox_role: "actionable" })),
  ];
  if (sha256(canonicalJson({ members, registry_version })) !== registry_sha256) {
    throw new Error("communication_truth_registry_checksum_invalid");
  }
  return { registry_version, registry_sha256, members };
}

export const mailboxRegistries = [
  registry(
    "communications_truth_internal_mailbox_registry_v1",
    "5c249f0470c09150806e4544af6825e9d29b4459474bbf3041b772b7f0de09b2",
    ["casey@moonsleep.co"],
  ),
  registry(
    "communications_truth_internal_mailbox_registry_v2",
    "d914d4f2fda5ba6e523e881f1e4a814b6def3fed0189e292a60c22aa625bbe4c",
    ["casey@moonsleep.co", "hello@moonsleep.co", "support@moonsleep.co"],
  ),
];
