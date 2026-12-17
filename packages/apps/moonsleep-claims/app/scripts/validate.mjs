// Read the reference implementation from Git objects, never the caller's working files.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createJiti } from "jiti";
import { replay } from "./replay.mjs";

const revision = "9c36fb02f7dcf6f77cf5d4ffec1fdc9719bcbb96";
const nex = resolve(process.argv[2] ?? "../../../../nex");
const root = process.cwd();
const scratch = mkdtempSync(join(root, "node_modules/claims-reference-"));
const load = createJiti(import.meta.url, { interopDefault: true, fsCache: false });
const jobs = "api/internal-jobs";
const apps = "runtime/domains/apps";
const names = ["relevance-classifier", "relevance-backfill", "investigator", "investigator-backfill", "workflow-health"];

try {
  for (const file of [
    ...["manifest", "store-naming", "hooks"].map(name => `${apps}/${name}`),
    "storage/job-acceptance-contract", "support/data/canonical-json",
    ...["mail-evidence", "moonsleep-gmail-classifier", "moonsleep-gmail-classifier-contract",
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
  for (const name of names) {
    const key = "INTERNAL_MOONSLEEP_CLAIMS_" + name.toUpperCase().replaceAll("-", "_");
    const contract = load(join(scratch, jobs, `moonsleep-claims-${name}-contract.ts`));
    const packaged = load(join(root, "jobs", name + "-contract.ts"));
    for (const suffix of ["_JOB_ID", "_JOB_NAME", "_SCRIPT_PATH"]) {
      assert.equal(packaged[key + suffix], contract[key + suffix]);
    }
    const job = { id: contract[key + "_JOB_ID"], name: contract[key + "_JOB_NAME"] };
    const spec = manifest["x-claims"].jobs[job.name];
    assert.equal(spec.module, `./jobs/${name}.ts`);
    const reference = resolveInternalMoonSleepClaimsHandler(contract[key + "_SCRIPT_PATH"]);
    const candidate = load(resolve(root, spec.module)).default;
    const expected = await replay(reference, job, name);
    const actual = await replay(candidate, job, name);
    assert.deepEqual(actual, expected, job.name);
    const used = [...new Set(actual.calls.map(([method]) => method))].sort();
    assert.deepEqual(used, [...spec.runtime_method_allowlist, ...spec.services].sort());
    console.log(job.name, "matched output and", actual.calls.length, "attempted calls");
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
