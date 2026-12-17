// Offline differential replay. Inspect Git objects only, never the Nex checkout.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createJiti } from "jiti";
import { replay } from "./replay.mjs";

const nex = process.argv[2];
assert(nex, "Usage: npm run validate -- /path/to/Napageneral/nex");
const revision = "9c36fb02f7dcf6f77cf5d4ffec1fdc9719bcbb96";
const load = createJiti(import.meta.url, { interopDefault: true, fsCache: false });
const scratch = mkdtempSync(path.resolve(".mail-replay-"));
const app = path.join(scratch, "app");
const internal = "api/internal-jobs/";
const jobs = {
  "moonsleep-communication-projector": "executeMoonSleepCommunicationProjector",
  "moonsleep-communication-projection-backfill": "executeMoonSleepCommunicationProjectionBackfill",
  "moonsleep-gmail-classifier": "executeMoonSleepGmailClassifier",
  "moonsleep-gmail-classification-backfill": "executeMoonSleepGmailClassificationBackfill",
};

function source(file) {
  const target = path.join(scratch, file + ".ts");
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(
    target,
    execFileSync("git", ["-C", nex, "show", revision + ":src/" + file + ".ts"]),
  );
  return target;
}

try {
  for (const entry of ["app.nexus.json", "SKILL.md", "hooks", "methods", "jobs"]) {
    cpSync(path.resolve(entry), path.join(app, entry), {
      recursive: true,
      filter: (file) => !file.endsWith(".test.ts"),
    });
  }
  source("runtime/domains/apps/store-naming");
  const { parseManifest, validateManifest } = load(source("runtime/domains/apps/manifest"));
  const manifest = parseManifest(path.join(app, "app.nexus.json"));
  assert.deepEqual(validateManifest(manifest, app), { errors: [], warnings: [] });
  const { loadLifecycleModuleDefault } = load(
    source("runtime/domains/apps/lifecycle-module-loader"),
  );
  const empty = (field) => ({ list: async () => ({ [field]: [] }) });
  const nexClient = {
    jobs: empty("jobs"),
    schedules: empty("schedules"),
    events: { subscriptions: empty("subscriptions") },
  };
  for (const file of Object.values(manifest.hooks)) {
    await loadLifecycleModuleDefault(path.join(app, file))({ app: manifest, nex: nexClient });
  }
  const methods = loadLifecycleModuleDefault(path.join(app, manifest.handler));
  assert.deepEqual(Object.keys(methods), Object.keys(manifest.methods));
  const health = await methods["moonsleep-mail.healthcheck"]();
  assert.equal(health.registration, "inert");
  assert.equal(health.packaged_jobs.length, 4);
  console.log(
    "Nex manifest clean, five hooks and read-only healthcheck loaded from isolated package",
  );

  for (const file of [
    "support/data/canonical-json",
    "storage/job-acceptance-contract",
    "runtime/domains/identity/contact-identifiers",
    internal + "mail-evidence",
    internal + "moonsleep-customer-loops-contract",
    internal + "moonsleep-loop-policy",
    internal + "operations-loops-contract",
  ])
    source(file);
  for (const file of Object.keys(jobs)) {
    source(internal + file);
    source(internal + file + "-contract");
  }
  const original = {};
  const packaged = {};
  for (const [file, entry] of Object.entries(jobs)) {
    const base = path.join(scratch, internal, file);
    const contract = load(base + "-contract.ts");
    const [name] = Object.entries(contract)
      .filter(([key]) => key.endsWith("_JOB_NAME"))
      .map(([, value]) => value);
    const spec = manifest.definitions.mailJobs[name];
    assert.equal(spec.script_path, "./jobs/" + file + ".ts");
    const local = load(path.join(app, "jobs", file + "-contract.ts"));
    for (const [key, value] of Object.entries(contract)) {
      if (!key.endsWith("_SCRIPT_PATH")) assert.deepEqual(local[key], value, key);
    }
    original[name] = load(base + ".ts")[entry];
    packaged[name] = load(path.join(app, spec.script_path)).default;
  }
  const baseline = await replay(original);
  const candidate = await replay(packaged);
  assert.deepEqual(candidate, baseline);
  console.log(
    `Nex ${revision}: ${candidate.length} matching synthetic runs including all service calls and receipts`,
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
