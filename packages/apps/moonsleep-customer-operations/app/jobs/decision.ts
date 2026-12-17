// Replay the incumbent inbox's one-decision-per-run identity. This pure check
// confers no authority. The privileged desk remains the sole decision writer.
const vectors = new Set(["semantic", "operational", "customer_send", "brief_revision", "reject"]);
export function decisionIdentity(
  run: {
    id: string;
    status: string;
    proposal: Record<string, unknown>;
    existingDecisionId: string | null;
  },
  request: { run_id: string; vector: string; decided_by: string },
  authenticatedOperator: string,
) {
  const id = request.run_id.trim();
  const actor = request.decided_by.trim();
  const vector = request.vector.trim();
  if (
    !id ||
    id !== run.id ||
    !actor ||
    actor !== authenticatedOperator ||
    !vectors.has(vector) ||
    run.status !== "completed" ||
    run.proposal.status !== "pending_review" ||
    run.existingDecisionId !== null
  ) {
    throw new Error("invalid or already decided proposal");
  }
  const brief = run.proposal.brief_revision_proposal as { text?: unknown } | null;
  if (vector === "brief_revision" && (typeof brief?.text !== "string" || !brief.text.trim())) {
    throw new Error("missing brief revision");
  }
  return {
    platform: "nex-derived",
    connection_id: "nex-internal-derived",
    provider_account_ref: "moonsleep.customer_operations",
    provider_record_id: "decision:" + id,
  };
}
