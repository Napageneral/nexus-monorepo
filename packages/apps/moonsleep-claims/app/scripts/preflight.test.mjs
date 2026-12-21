import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { diagnoseClaims } from "./preflight.mjs";

const manifest = JSON.parse(readFileSync(new URL("../app.nexus.json", import.meta.url), "utf8"));
const specs = Object.entries(manifest["x-claims"].jobs);
const history = "unverifiable history requires separate review";
function fixture() {
  const review = {
    release_id: "release",
    installed_release_id: "installed",
    workspace_id: "w",
    opt_in: true,
    session_id: "s",
    admission_job_id: "admission",
    mailbox: "mail",
    job_ids: {},
    legacy_receipts: Array.from({ length: 466 }, (_, i) => ({
      job_run_id: "run-" + i,
      fingerprint_disposition: "legacy_unverifiable",
      evidence_disposition: "legacy_unverifiable",
      request_fingerprint: null,
      input_sha256: null,
      execution_envelope_sha256: null,
    })),
  };
  const jobs = specs.map(([name, spec]) => {
    const module = spec.module.split("/").pop().replace(".ts", "");
    const id = (review.job_ids[module] = "job-" + module);
    const config =
      module === "investigator"
        ? { investigator_session_id: "s" }
        : module === "relevance-backfill"
          ? { classifier_job_id: "job-relevance-classifier" }
          : module === "workflow-health"
            ? {
                admission_job_id: "admission",
                classifier_job_id: "job-relevance-classifier",
                investigator_job_id: "job-investigator",
              }
            : { investigator_job_id: "job-investigator" };
    const binding = () => ({
      execution_profile_revision_id: "isolated",
      runtime_method_allowlist: [...spec.runtime_method_allowlist],
      profile: {
        id: "isolated",
        execution_mode: "isolated_process",
        runtime_method_allowlist: [...spec.runtime_method_allowlist],
      },
    });
    return {
      name,
      id,
      workspace_id: "w",
      default_revision_id: "old-" + id,
      config,
      rollback: {
        ...binding(),
        id: "old-" + id,
        script_path: "internal://moonsleep-claims-" + module + "-v1",
      },
      worker: {
        ...binding(),
        job_id: id,
        workspace_id: "w",
        tenant_id: "moonsleep",
        scope_matches: true,
        parent_verified: true,
        admitted: true,
        targets: { ...config },
        connection_ids: ["mail", "nex-internal-derived"],
      },
    };
  });
  return [
    review,
    {
      jobs,
      sessions: [{ id: "s", workspace_id: "w" }],
      legacy_receipts: structuredClone(review.legacy_receipts),
      release: {
        package_id: manifest.id,
        status: "active",
        release_state: "verified_active",
        active_version: manifest.version,
        desired_version: manifest.version,
        active_release_id: "release",
        desired_release_id: "release",
        installed_release_id: "installed",
      },
    },
  ];
}

describe("offline Claims blockers", () => {
  it("preserves all 466 rows, holds on unverifiable history and detects invented proofs", () => {
    const [review, capture] = fixture();
    const before = structuredClone(capture);
    expect(diagnoseClaims(review, capture)).toEqual([history]);
    expect(capture).toEqual(before);
    for (const field of ["request_fingerprint", "input_sha256", "execution_envelope_sha256"]) {
      const changed = structuredClone(capture);
      changed.legacy_receipts[465][field] = "a".repeat(64);
      expect(diagnoseClaims(review, changed)).toContain("missing or altered legacy evidence");
    }
    capture.legacy_receipts.pop();
    expect(diagnoseClaims(review, capture)).toContain("missing or altered legacy evidence");
  });

  it.each(specs.map(([name]) => name))(
    "checks both bindings and worker authority for %s",
    (name) => {
      for (const change of [
        (row) => {
          row.rollback.execution_profile_revision_id = null;
        },
        (row) => {
          row.rollback.runtime_method_allowlist = null;
        },
        (row) => row.rollback.runtime_method_allowlist.push("extra"),
        (row) => row.rollback.profile.runtime_method_allowlist.pop(),
        (row) => {
          row.worker.profile.execution_mode = "inline";
        },
        (row) => {
          row.worker.workspace_id = "other";
        },
        (row) => {
          row.worker.parent_verified = false;
        },
        (row) => {
          row.worker.scope_matches = false;
        },
        (row) => {
          row.worker.admitted = false;
        },
        (row) => {
          row.worker.connection_ids = ["*"];
        },
        (row) => row.worker.runtime_method_allowlist.pop(),
        (row) => {
          row.config = {};
        },
        (row) => {
          row.worker.targets = {};
        },
      ]) {
        const [review, capture] = fixture();
        change(capture.jobs.find((job) => job.name === name));
        expect(diagnoseClaims(review, capture).some((reason) => reason.startsWith(name))).toBe(
          true,
        );
      }
    },
  );

  it.each([false, null, undefined, "true"])("requires literal consent, received %s", (flag) => {
    const [review, capture] = fixture();
    review.opt_in = flag;
    expect(diagnoseClaims(review, capture)).toContain("investigator consent or scoped session");
  });

  it("reports absent release, missing target and unresolved session together", () => {
    const [review, capture] = fixture();
    capture.release = null;
    capture.sessions[0].workspace_id = "foreign";
    capture.jobs.find((j) => j.id === "job-relevance-classifier").config = {};
    expect(diagnoseClaims(review, capture)).toEqual([
      "missing or mismatched Claims release",
      "investigator consent or scoped session",
      "moonsleep.claims.gmail_relevance_classifier_v1 target",
      history,
    ]);
  });
});
