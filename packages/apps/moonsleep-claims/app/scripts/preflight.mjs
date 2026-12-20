// Offline diagnostics only. Neither input can authorize a transfer.
import { readFileSync } from "node:fs";
import { isDeepStrictEqual as equal } from "node:util";

const manifest = JSON.parse(readFileSync(new URL("../app.nexus.json", import.meta.url), "utf8"));
const jobs = manifest["x-claims"].jobs;
const present = (value) => typeof value === "string" && value.trim() !== "" && value !== "*";
const exact = (actual, expected) =>
  Array.isArray(actual) && equal(actual.toSorted(), expected.toSorted());

export function diagnoseClaims(review, capture) {
  const blockers = [];
  const check = (ok, reason) => {
    if (!ok) blockers.push(reason);
  };
  const release = capture.release;
  check(
    release?.package_id === manifest.id &&
      release.status === "active" &&
      release.release_state === "verified_active" &&
      release.active_version === manifest.version &&
      release.desired_version === manifest.version &&
      present(review.release_id) &&
      release.active_release_id === review.release_id &&
      release.desired_release_id === review.release_id &&
      present(review.installed_release_id) &&
      release.installed_release_id === review.installed_release_id,
    "missing or mismatched Claims release",
  );

  const { workspace_id, session_id, job_ids, mailbox } = review;
  const ids = Object.values(job_ids);
  check(
    ids.length === 5 && ids.every(present) && new Set(ids).size === 5 && capture.jobs.length === 5,
    "job inventory",
  );
  check(
    review.opt_in === true &&
      present(session_id) &&
      present(workspace_id) &&
      capture.sessions.filter((s) => s.id === session_id && s.workspace_id === workspace_id)
        .length === 1,
    "investigator consent or scoped session",
  );

  for (const [name, spec] of Object.entries(jobs)) {
    const module = spec.module.slice("./jobs/".length, -3);
    const rows = capture.jobs.filter((row) => row.name === name);
    const row = rows[0];
    if (rows.length !== 1 || !present(job_ids[module]) || row.id !== job_ids[module]) {
      blockers.push(name + " identity");
      continue;
    }
    const { rollback, worker, config } = row;
    const methods = spec.runtime_method_allowlist;
    check(
      rollback?.script_path === "internal://moonsleep-claims-" + module + "-v1" &&
        present(rollback.id) &&
        rollback.id === row.default_revision_id &&
        exact(rollback.runtime_method_allowlist, methods),
      name + " rollback revision or grants",
    );
    for (const [label, binding] of [
      ["rollback", rollback],
      ["worker", worker],
    ]) {
      const profile = binding?.profile;
      check(
        present(binding?.execution_profile_revision_id) &&
          profile?.id === binding.execution_profile_revision_id &&
          profile.execution_mode === "isolated_process" &&
          Array.isArray(profile.runtime_method_allowlist) &&
          methods.every(
            (m) =>
              profile.runtime_method_allowlist.includes(m) ||
              profile.runtime_method_allowlist.includes("*"),
          ),
        name + " " + label + " profile",
      );
    }
    const connections = worker?.connection_ids;
    check(
      present(workspace_id) &&
        row.workspace_id === workspace_id &&
        worker?.workspace_id === workspace_id &&
        worker.job_id === row.id &&
        worker.tenant_id === "moonsleep" &&
        worker.scope_matches === true &&
        worker.parent_verified === true &&
        worker.admitted === true &&
        exact(worker.runtime_method_allowlist, methods) &&
        present(mailbox) &&
        Array.isArray(connections) &&
        connections.every(present) &&
        connections.includes(mailbox) &&
        (["workflow-health", "relevance-backfill"].includes(module) ||
          connections.includes("nex-internal-derived")),
      name + " worker envelope",
    );
    const targets =
      module === "investigator"
        ? { investigator_session_id: session_id }
        : module === "relevance-backfill"
          ? { classifier_job_id: job_ids["relevance-classifier"] }
          : module === "workflow-health"
            ? {
                admission_job_id: review.admission_job_id,
                classifier_job_id: job_ids["relevance-classifier"],
                investigator_job_id: job_ids.investigator,
              }
            : { investigator_job_id: job_ids.investigator };
    check(
      Object.entries(targets).every(
        ([key, value]) =>
          present(value) && config?.[key] === value && worker?.targets?.[key] === value,
      ),
      name + " target",
    );
  }

  // Compare against the independently preserved original rows. Never derive missing hashes.
  const original = review.legacy_receipts;
  const legacy = capture.legacy_receipts;
  check(
    Array.isArray(original) &&
      original.length > 0 &&
      new Set(original.map((r) => r.job_run_id)).size === original.length &&
      original.every(
        (r) =>
          present(r.job_run_id) &&
          r.fingerprint_disposition === "legacy_unverifiable" &&
          r.evidence_disposition === "legacy_unverifiable" &&
          r.request_fingerprint === null &&
          r.input_sha256 === null &&
          r.execution_envelope_sha256 === null,
      ) &&
      equal(original, legacy),
    "missing or altered legacy evidence",
  );
  if (original?.length || legacy?.length)
    blockers.push("unverifiable history requires separate review");
  return blockers;
}
