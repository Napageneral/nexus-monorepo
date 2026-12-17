import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { INTERNAL_MOONSLEEP_CLAIMS_INVESTIGATOR_JOB_NAME as investigator } from "../jobs/investigator-contract.js";
import { INTERNAL_MOONSLEEP_CLAIMS_INVESTIGATOR_BACKFILL_JOB_NAME as review } from "../jobs/investigator-backfill-contract.js";
import { INTERNAL_MOONSLEEP_CLAIMS_RELEVANCE_BACKFILL_JOB_NAME as scan } from "../jobs/relevance-backfill-contract.js";
import { INTERNAL_MOONSLEEP_CLAIMS_RELEVANCE_CLASSIFIER_JOB_NAME as classifier } from "../jobs/relevance-classifier-contract.js";
import { INTERNAL_MOONSLEEP_CLAIMS_WORKFLOW_HEALTH_JOB_NAME as health } from "../jobs/workflow-health-contract.js";

// These are the required ctx.invoke methods, not grants. Derived records and models
// are attempt services. The privileged Claims owner reader stays inside Nex.
function staged(module: string, methods: string[], services: string[] = []) {
  return { module: `./jobs/${module}.ts`, status: "inactive", runtime_method_allowlist: methods, services };
}

const backfill = ["jobs.invoke", "jobs.runs.list", "records.list"];
const expected = {
  schedules: [],
  subscriptions: [],
  jobs: {
    [classifier]: staged("relevance-classifier", ["jobs.invoke", "records.get"], [
      "derivedRecords.lookup", "derivedRecords.commit", "models.generateStructured",
    ]),
    [scan]: staged("relevance-backfill", backfill, ["derivedRecords.lookup"]),
    [investigator]: staged("investigator", ["agents.sessions.send", "records.get", "records.list"]),
    [review]: staged("investigator-backfill", backfill),
    [health]: staged("workflow-health", ["jobs.idempotency.list", "jobs.runs.list", "records.get"], [
      "derivedRecords.commit",
    ]),
  },
};

// Stage 1 owns no definitions. Even an inactive jobs.update would disable the old
// owner. Validate locally before returning, so no failure path needs a compensating write.
export default async function checkStagedWork(ctx: { app: { id: string } }): Promise<void> {
  const manifest = JSON.parse(readFileSync(new URL("../app.nexus.json", import.meta.url), "utf8"));
  if (ctx.app.id !== "moonsleep-claims" || manifest.id !== ctx.app.id ||
      !isDeepStrictEqual(manifest["x-claims"], expected)) {
    throw new Error("Unexpected MoonSleep Claims app or staged job contract");
  }
}
