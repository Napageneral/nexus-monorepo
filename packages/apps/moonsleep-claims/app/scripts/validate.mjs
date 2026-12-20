// Read the reference implementation from Git objects, never the caller's working files.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createJiti } from "jiti";
import { replay } from "./replay.mjs";

const revision = "0d185df29b849ee919fb98b06b6f5fcf026e003e";
const nex = resolve(process.argv[2] ?? "../../../../nex");
const root = process.cwd();
const scratch = mkdtempSync(join(root, "node_modules/claims-reference-"));
const load = createJiti(import.meta.url, { interopDefault: true, fsCache: false });
const jobs = "api/internal-jobs";
const apps = "runtime/domains/apps";
const names = ["relevance-classifier", "relevance-backfill", "investigator", "investigator-backfill", "workflow-health"];

try {
  for (const file of [
    ...["manifest", "store-naming", "hooks", "lifecycle-module-loader"].map(name => `${apps}/${name}`),
    "storage/job-acceptance-contract", "support/data/canonical-json",
    ...["operations-values", "mail-evidence", "moonsleep-backfill-page", "moonsleep-gmail-classifier", "moonsleep-gmail-classifier-contract",
      "moonsleep-communication-projector-contract"].map(name => `${jobs}/${name}`),
    ...["internal-handler", "logical-email", "source-scope", ...names,
      ...names.map(name => name + "-contract")].map(name => `${jobs}/moonsleep-claims-${name}`),
  ]) {
    const target = join(scratch, file + ".ts");
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, execFileSync("git", ["-C", nex, "show", `${revision}:src/${file}.ts`]));
  }

  const { parseManifest, validateManifest } = load(join(scratch, apps, "manifest.ts"));
  const { executeLifecycleHook } = load(join(scratch, apps, "hooks.ts"));
  const manifest = parseManifest(join(root, "app.nexus.json"));
  assert.deepEqual(validateManifest(manifest, root), { errors: [], warnings: [] });
  assert.ok(existsSync(resolve(root, manifest.skill)));
  assert.equal(manifest.version, load(join(root, "package.json")).version);
  for (const hookName of ["onInstall", "onActivate", "onDeactivate", "onUpgrade", "onUninstall"]) {
    assert.ok(manifest.hooks[hookName]);
    const result = await executeLifecycleHook({
      manifest, packageDir: root, hookName, context: { app: { id: manifest.id } },
    });
    assert.equal(result.success, true, result.error);
  }
  console.log("Nex manifest and lifecycle validation passed at", revision);

  const { resolveInternalMoonSleepClaimsHandler } =
    load(join(scratch, jobs, "moonsleep-claims-internal-handler.ts"));
  assert.equal(resolveInternalMoonSleepClaimsHandler("internal://moonsleep-claims-stale-v1"), null);
  const staged = manifest["x-claims"];
  assert.deepEqual(staged.schedules, []);
  assert.deepEqual(staged.subscriptions, []);
  assert.equal(Object.keys(staged.jobs).length, names.length);

  // No local dispatcher, factory, route predicates or obsolete parser copies.
  const files = readdirSync("jobs").filter(f => f.endsWith(".ts") && !/\.test(-fixture)?\.ts$/.test(f));
  assert.deepEqual(files.sort(), [
    "admission", "context", "gmail-message", "logical-email", "mail-evidence", "source-scope",
    ...names, ...names.map(name => name + "-contract"),
  ].map(name => name + ".ts").sort());
  for (const file of files) {
    const source = readFileSync(join("jobs", file), "utf8");
    assert.doesNotMatch(source, /createInternalMoonSleepClaims|isMoonSleepClaims\w+ScriptPath/);
    if (file !== "mail-evidence.ts") assert.doesNotMatch(source, /function (asObject|asString|asInteger|boundedInteger|nonRetryable)\(/);
  }

  // Inventory the owning Git tree, including the tests that need coverage
  // transferred before retirement. Never infer dead code from inactivity.
  const prefix = "moonsleep-claims-";
  const inventory = execFileSync("git", ["-C", nex, "ls-tree", "--name-only", revision + ":src/" + jobs],
    { encoding: "utf8" }).split("\n").filter(file => file.startsWith(prefix));
  assert.deepEqual(inventory.sort(), [
    "internal-handler", "internal-handler.test", "logical-email", "source-scope", "source-scope.test",
    ...names.flatMap(name => [name, name + "-contract", name + ".test"]),
  ].map(name => prefix + name + ".ts").sort());

  const references = {};
  const candidates = {};
  for (const name of names) {
    const key = "INTERNAL_MOONSLEEP_CLAIMS_" + name.toUpperCase().replaceAll("-", "_");
    const contract = load(join(scratch, jobs, `moonsleep-claims-${name}-contract.ts`));
    const packaged = load(join(root, "jobs", name + "-contract.ts"));
    // Nex retired its unused labels. Pin the installed identity separately
    // and compare every remaining export, including versions and limits.
    const stem = name.replaceAll("-", "_");
    const label = name === "investigator" ? "persistent_investigator" :
      name.startsWith("relevance-") ? "gmail_" + stem : stem;
    const job = { id: `jobdef_moonsleep_claims_${stem}_v1`, name: `moonsleep.claims.${label}_v1` };
    assert.deepEqual({ ...packaged }, {
      ...contract, [key + "_JOB_ID"]: job.id, [key + "_JOB_NAME"]: job.name,
    });
    const spec = staged.jobs[job.name];
    assert.equal(spec.module, `./jobs/${name}.ts`);
    assert.equal(spec.status, "inactive");
    references[name] = { ...job, handler: resolveInternalMoonSleepClaimsHandler(contract[key + "_SCRIPT_PATH"]) };
    candidates[name] = { ...job, handler: load(resolve(root, spec.module)).default };
  }

  const { finalAdmissionRefusal } = load(join(root, "jobs/job-admission-refusal.test-fixture.ts"));
  for (const scenario of ["empty", "partial", "full", "duplicate", "retryable", "non-retryable",
    "no-effect", "refused", "unreadable-holder", "unhealthy"]) {
    const expected = await replay(references, scenario, finalAdmissionRefusal);
    const actual = await replay(candidates, scenario, finalAdmissionRefusal);
    assert.deepEqual(actual, expected, scenario);
    for (const [name, job] of Object.entries(candidates)) {
      const spec = staged.jobs[job.name];
      const calls = actual.filter(r => r.name === name).flatMap(r => r.calls);
      for (const [service, allowed] of [[false, spec.runtime_method_allowlist], [true, spec.services]]) {
        const used = new Set(calls.filter(call => call[2] === service).map(([method]) => method));
        for (const method of used) assert.ok(allowed.includes(method), job.name + " " + method);
        if (scenario === "full") assert.deepEqual([...used].sort(), [...allowed].sort());
      }
    }
    console.log(scenario, "matched", actual.length, "attempts and", actual.flatMap(r => r.calls).length, "calls");
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
