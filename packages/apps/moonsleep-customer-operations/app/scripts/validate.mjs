import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import ts from "typescript";

const manifestPath = resolve("app.nexus.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
assert.equal(manifest.id, "moonsleep-customer-operations");
assert.equal(manifest.version, JSON.parse(readFileSync("package.json", "utf8")).version);
assert.equal(Object.keys(manifest.hooks).length, 5);
for (const path of [manifest.handler, manifest.skill, ...Object.values(manifest.hooks)]) {
  assert.ok(existsSync(path), path);
}
const work = manifest.definitions.runtimeWork;
assert.equal(Object.keys(work.jobs).length, 12);
assert.equal(Object.values(work.jobs).filter((j) => j.schedule).length, 6);
assert.deepEqual(work.subscriptions, []);
for (const job of Object.values(work.jobs)) {
  assert.equal(job.status, "inactive");
  if (job.schedule) assert.equal(job.schedule.enabled, false);
  assert.ok(existsSync(job.script_path));
  assert.ok(job.runtime_method_allowlist.length);
}
console.log("Inert package manifest OK");

// Also run Nex's own validator straight from Git when its source is available.
// Do not load the developer checkout, its dependencies or any runtime profile.
if (process.env.NEX_SOURCE) {
  const ref = "9c36fb02f7dcf6f77cf5d4ffec1fdc9719bcbb96";
  const fromNex = (path) =>
    execFileSync("git", ["-C", process.env.NEX_SOURCE, "show", ref + ":src/" + path + ".ts"], {
      encoding: "utf8",
    });
  const differences = [];
  function compare(name, source) {
    if (readFileSync("jobs/" + name + ".ts", "utf8").trim() !== source.trim()) {
      differences.push(name + ".ts");
    }
  }
  for (const name of [
    "operations-close-loops",
    "operations-loops",
    "operations-loops-contract",
    "operations-input-cursor",
    "operations-digest-poll",
    "operations-values",
    "mail-evidence",
  ]) {
    const source = fromNex("api/internal-jobs/" + name)
      .replaceAll("../server-work.js", "./runtime.js")
      .replaceAll("../../storage/core-graph.js", "./runtime.js")
      .replaceAll("../../support/data/canonical-json.js", "./canonical-json.js");
    compare(name, source);
  }
  compare("canonical-json", fromNex("support/data/canonical-json"));
  function moduleUrl(name, imports = {}) {
    let source = fromNex("runtime/domains/apps/" + name);
    for (const [key, value] of Object.entries(imports)) source = source.replace(key, value);
    const js = ts.transpileModule(source, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2023,
        module: ts.ModuleKind.ESNext,
      },
    }).outputText;
    return "data:text/javascript;base64," + Buffer.from(js).toString("base64");
  }
  const { parseManifest, validateManifest } = await import(
    moduleUrl("manifest", {
      "./store-naming.js": moduleUrl("store-naming"),
    })
  );
  assert.deepEqual(validateManifest(parseManifest(manifestPath), process.cwd()), {
    errors: [],
    warnings: [],
  });
  console.log("Nex validateManifest OK at " + ref);
  assert.equal(differences.length, 0, "Pinned source differs in " + differences.join(", "));
  console.log("Pinned operations primitives match Nex");
}
