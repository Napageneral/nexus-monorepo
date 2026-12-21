// Node 24. Point NEX_SOURCE_ROOT at an offline Nex archive (INDEX.md baseline or 0c3ddd87ee).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const apps = import.meta.dirname;
const nex = join(process.env.NEX_SOURCE_ROOT ?? join(apps, "../../nex"), "src");
const read = (...parts) => readFileSync(join(...parts), "utf8");
const json = (...parts) => JSON.parse(read(...parts));
const moduleAt = (...parts) => import(pathToFileURL(join(...parts)).href);
const root = (name) => join(apps, "moonsleep-" + name, "app");
const manifest = (name) => json(root(name), "app.nexus.json");
const families = new Map([
  ["claims", manifest("claims")["x-claims"].jobs],
  ["mail", manifest("mail").definitions.mailJobs],
  ["customer-operations", manifest("customer-operations").definitions.runtimeWork.jobs],
  ["supply-operations", manifest("supply-operations").definitions],
]);
const names = [...families.keys(), "commerce", "partner-communications"];

function sources(dir, filter = () => true) {
  return readdirSync(dir, { recursive: true })
    .filter(file => file.endsWith(".ts") && !/\.(test|spec|test-fixture)\.ts$/.test(file) && filter(file))
    .map(file => read(dir, file)).join("\n");
}
const code = new Map(names.map(name => [name, readdirSync(root(name))
  .filter(dir => ["jobs", "hooks", "methods", "src"].includes(dir))
  .map(dir => sources(join(root(name), dir))).join("\n")]));

function constants(text, suffix) {
  const values = [...text.matchAll(/export const (\w+)\s*=\s*"([^"]+)"/g)];
  return new Map(values.filter(([, key]) => key.endsWith(suffix))
    .map(([, key, value]) => [key.replace(/^INTERNAL_/, "").slice(0, -suffix.length), value]));
}

test("4.3.0 keeps the full MoonSleep registry and independent Core subset", () => {
  execFileSync(process.execPath, [join(apps, "../../contracts/object-registry/v2/registry-tools.mjs"), "--self-test"]);
});

test("27 inactive jobs pair to exactly the tenant dispatcher's 26 cases", () => {
  const contracts = sources(join(nex, "api/internal-jobs"), f => /^moonsleep-.*-contract\.ts$/.test(f));
  const paths = constants(contracts, "_SCRIPT_PATH");
  const incumbentNames = constants(contracts, "_JOB_NAME");
  assert.match(read(nex, "api/job-handler-loader.ts"), /startsWith\("internal:\/\/moonsleep-"\) && hasMoonSleepTenant\(\)/);
  const dispatcher = read(nex, "api/moonsleep-job-dispatch.ts");
  const cases = [...dispatcher.matchAll(/case INTERNAL_(MOONSLEEP_\w+)_SCRIPT_PATH:/g)].map(m => m[1]);
  assert.equal(cases.length, 26);
  const paired = new Set();
  const expectedPaths = new Map();
  assert.deepEqual([...families.values()].map(jobs => Object.keys(jobs).length), [5, 4, 12, 6]);
  for (const [app, jobs] of families) {
    const local = code.get(app);
    const localPaths = constants(local, "_SCRIPT_PATH");
    const jobNames = constants(local, "_JOB_NAME");
    const allowedPaths = new Set();
    expectedPaths.set(app, allowedPaths);
    assert.deepEqual(new Set(jobNames.values()), new Set(Object.keys(jobs)), app);
    for (const [key, name] of jobNames) {
      const job = jobs[name];
      if (incumbentNames.has(key)) assert.equal(name, incumbentNames.get(key), key);
      const route = ["MOONSLEEP_CUSTOMER_COHORT_POLL", "MOONSLEEP_CUSTOMER_NODE_COUNTS_POLL"].includes(key)
        ? "MOONSLEEP_CUSTOMER_DIGEST_POLL" : key;
      const path = paths.get(route);
      assert.ok(path && cases.includes(route), name);
      paired.add(route);
      if (app !== "mail") allowedPaths.add(path);
      assert.equal(job.status, "inactive", name);
      const file = job.module ?? job.script ?? job.script_path;
      assert.match(file, /^\.\/jobs\/[\w-]+\.ts$/);
      const entry = read(root(app), file);
      if (app === "supply-operations") assert.ok(entry.includes('"' + name + '"'), file);
      if (app === "customer-operations") assert.equal(file, "./jobs/index.ts");
      if (job.schedule) assert.equal(job.schedule.enabled, false, name);
      if (app === "mail" || app === "claims") {
        const stem = path.slice("internal://".length, -3).replace(/^moonsleep-claims-/, "");
        assert.equal(file, "./jobs/" + stem + ".ts");
      }
      if (app !== "mail") assert.equal(localPaths.get(route), path, name);
      if (app === "customer-operations") assert.equal(job.paired_route, path, name);
    }
    JSON.stringify(manifest(app), (key, value) => {
      if (key === "enabled") assert.equal(value, false, app);
      if (key === "subscriptions" || key === "schedules") assert.deepEqual(value, [], app);
      return value;
    });
  }
  assert.deepEqual(paired, new Set(cases));
  for (const app of names) {
    const text = code.get(app) + JSON.stringify(manifest(app));
    const found = new Set(text.match(/internal:\/\/[\w-]+/g) ?? []);
    assert.deepEqual(found, expectedPaths.get(app) ?? new Set(), app);
  }
});

test("tenant bindings pin intake and investigation/turn independently of lane", () => {
  const bindings = read(nex, "storage/job-execution-profile-bindings.ts");
  const revisions = read(nex, "storage/job-execution-profiles.ts");
  assert.match(bindings, /hasMoonSleepTenant\(\)\s*\?/);
  const pins = [...bindings.matchAll(/moonsleep(\w+): JOB_EXECUTION_PROFILE_REVISION_IDS\.(\w+)/g)];
  assert.equal(pins.length, 4);
  const jobs = Object.assign({}, ...families.values());
  for (const [, binding, profile] of pins) {
    const name = {
      CustomerIntake: "customer_operations.intake",
      CustomerInvestigation: "customer_operations.investigate_no_effect",
      SupplyIntake: "supply_operations.intake",
      SupplyTurn: "supply_operations.turn",
    }[binding];
    const id = jobs["moonsleep." + name + "_v1"].execution_profile_revision_id;
    assert.ok(id && revisions.includes(profile + ': "' + id + '"'), binding);
  }
  for (const [name, job] of Object.entries(families.get("customer-operations"))) {
    const agent = /\.(investigate_no_effect|daily_review|agent_turn)_v1$/.test(name);
    assert.equal(job.execution_profile_revision_id,
      agent ? "job_profile_agent_r1" : "job_profile_adapter_projection_r1", name);
  }
  for (const [app, text] of code) {
    const all = text + JSON.stringify(manifest(app));
    for (const [id] of all.matchAll(/job_profile_\w+/g)) assert.ok(revisions.includes('"' + id + '"'), id);
  }
});

test("host calls resolve to Nex handlers, the Shopify adapter, or explicit cutover gaps", () => {
  const handlers = sources(join(nex, "api/server-methods"));
  const agents = sources(join(nex, "capabilities/agents"));
  const catalog = handlers + "\n" + agents;
  const available = new Set([...catalog.matchAll(/^\s*"([\w.-]+)":/gm)].map(m => m[1]));
  for (const [key, id] of constants(agents, "_CAPABILITY_ID")) {
    if (agents.includes("[" + key + "_CAPABILITY_ID]:")) available.add(id);
  }
  const shopify = json(apps, "../adapters/shopify/adapter.nexus.json").methods;
  const profile = read(nex, "capabilities/profile-operations.ts");
  assert.match(profile, /hasMoonSleepTenant\(\)\s*\?/);
  const server = read(nex, "api/server-methods.ts");
  const profileHandlers = server.match(/const profileHandlers = hasMoonSleepTenant\(\)\s*\?\s*\{([^}]+)\}/)?.[1];
  assert.ok(profileHandlers);
  assert.match(server, /^ {2}\.\.\.profileHandlers,/m);
  const tenant = new Set();
  for (const name of ["Customer", "Supply"]) {
    const domain = name.toLowerCase();
    const file = "moonsleep-" + domain + "-operations.ts";
    assert.ok(profile.includes(file.replace(".ts", ".js")), file);
    const capabilities = read(nex, "capabilities", file);
    const taxonomy = "MOONSLEEP_" + domain.toUpperCase() + "_OPERATIONS_RUNTIME_OPERATION_TAXONOMY";
    assert.ok(profile.includes("..." + domain + "?." + taxonomy), taxonomy);
    const registration = capabilities.match(new RegExp(
      "^export const " + taxonomy + "[^=;]*=\\s*([^;]+);", "m"))?.[1];
    assert.ok(registration, taxonomy);
    // INDEX.md's archive uses direct keys. Newer Nex builds the same map from paired descriptors.
    const descriptors = capabilities.match(/^const descriptors = \[([\s\S]*?)^\];/m)?.[1];
    if (descriptors !== undefined) {
      assert.equal(registration.replace(/\s/g, ""),
        "Object.fromEntries(descriptors.map(({capability,operation})=>[capability.id,operation]))", taxonomy);
    }
    const handlerMap = `moonSleep${name}OperationsHandlers`;
    const module = "./server-methods/" + file.replace(".ts", ".js");
    assert.ok(profileHandlers.replace(/\s+\./g, ".").includes(
      `...(await import("${module}")).${handlerMap},`), handlerMap);
    const methods = read(nex, "api/server-methods", file).match(new RegExp(
      `^export const ${handlerMap}[^=;]*=\\s*{([\\s\\S]*?)^};`, "m"))?.[1];
    assert.ok(methods, file);
    for (const [, key, id] of capabilities.matchAll(/export const (\w+_OPERATION_ID)\s*=\s*"([^"]+)"/g)) {
      const stem = key.slice(0, -"_OPERATION_ID".length);
      const capability = stem + "_CAPABILITY";
      const operation = stem + "_RUNTIME_OPERATION";
      assert.match(capabilities, new RegExp(`^export const ${capability}[^=;]*=\\s*{\\s*id: ${key},`, "m"), id);
      assert.match(capabilities, new RegExp(`^export const ${operation}[^=;]*=\\s*{`, "m"), id);
      if (descriptors !== undefined) {
        const pair = `{\\s*capability: ${capability},\\s*operation: ${operation},\\s*}`;
        assert.match(descriptors, new RegExp(`^\\s*${pair},`, "m"), id + " descriptor");
      } else {
        assert.match(registration, new RegExp(`^\\s*\\[${key}\\]:\\s*${operation},`, "m"), id + " taxonomy");
      }
      assert.ok(new RegExp(`^  \\[${key}\\]: async \\(`, "m").test(methods), id + " handler");
      tenant.add(id);
    }
  }
  assert.equal(tenant.size, 5);
  const proposed = new Map([
    ["customer-operations", ["bound.ensure", "bound.get", "bound.list", "workspace.check",
      "workspace.outbox", "workspace.prepare", "workspace.read_marker"].map(s => "agents.sessions." + s)],
    ["supply-operations", ["sessions.bind", "sessions.list", "sessions.roles", "workspace.inputs",
      "workspace.outbox", "workspace.prepare"].map(s => "moonsleep.supply_operations." + s)],
  ]);
  for (const [app, text] of code) {
    const jobs = Object.values(families.get(app) ?? {});
    const declared = new Set(jobs.flatMap(job => [
      ...job.runtime_method_allowlist, ...(job.required_host_methods ?? []),
    ]));
    const calls = new Set(declared);
    if (app === "commerce") {
      for (const [, list] of text.matchAll(/_RUNTIME_METHOD_ALLOWLIST = JSON\.stringify\((\[[^\]]+\])\)/g)) {
        for (const [, method] of list.matchAll(/"([\w.-]+)"/g)) calls.add(method);
      }
    }
    if (app === "mail") {
      for (const id of manifest(app).definitions.mailHooks.runtime_method_allowlist) calls.add(id);
    }
    for (const [, method] of text.matchAll(/\b(?:nex|runtime)\.([\w.]+(?:\["line-items"\]\.[\w]+)?)\(/g)) {
      if (method !== "callMethod") calls.add(method.replace('["line-items"]', ".line-items"));
    }
    for (const [, method] of text.matchAll(/\b(?:invoke|callMethod)(?:<[^;()]*>)?\(\s*["']([\w.-]+)["']/g)) {
      calls.add(method);
    }
    const scoped = /["']((?:moonsleep\.(?:customer|supply)_operations\.(?:inspect|inbox|sessions|workspace)|agents\.sessions\.(?:workspace|bound))[\w.]*)["']/g;
    const used = new Set([...text.matchAll(scoped)].map(m => m[1]));
    assert.deepEqual(used, new Set([...declared].filter(m => tenant.has(m) || proposed.get(app)?.includes(m))), app);
    for (const id of calls) {
      if (tenant.has(id)) assert.ok(declared.has(id) && id.startsWith("moonsleep." + app.replace("-", "_") + "."), id);
    }
    const missing = [...calls].filter(m => !available.has(m) && !tenant.has(m) &&
      !(app === "commerce" && Object.hasOwn(shopify, m)));
    assert.deepEqual(missing.sort(), (proposed.get(app) ?? []).sort(), app);
  }
});

test("relay recognition follows the workspace policy without claiming alias or Fact authority", async () => {
  const policy = await moduleAt(nex, "runtime/domains/moonsleep/identity-policy.ts");
  const evidence = read(nex, "runtime/domains/memory/continuous-evidence.ts");
  const reserved = [...evidence.matchAll(/case "(moonsleep\.accepted_operational_observation\.[^"]+)"/g)];
  assert.equal(reserved.length, 4);
  for (const [app, text] of code) {
    const declarations = text + JSON.stringify(manifest(app)) +
      (app === "partner-communications" ? read(root(app), "contracts/partner-canonical-profiles.v1.json") : "");
    assert.doesNotMatch(declarations, /\b(?:alias_source|aliasSource|acceptsAlias|aliases\.(?:register|resolve)|entities\.merge)\b/);
    assert.ok(!declarations.includes(policy.customerAliasMergeRule), app);
    for (const [, profile] of reserved) assert.ok(!declarations.includes(profile), app + " " + profile);
  }
  for (const app of ["mail", "customer-operations", "supply-operations"]) {
    const local = await moduleAt(root(app), "jobs", app === "mail" ? "mail-addresses.ts" : "contact-identifiers.ts");
    for (const address of [null, "CONTACT@mail.moonsleep.co", "NOTIFY@web3forms.com",
      "user@APP.WEB3FORMS.COM", "contact@moonsleep.co", "user@app.web3forms.com.invalid"]) {
      assert.equal(local.contactFormRelay(address), policy.contactFormRelay(address), app);
      assert.equal(local.isWeb3FormsRelayAddress(address), policy.isWeb3FormsRelayAddress(address), app);
    }
  }
});

test("package entry points have no runtime dependency on retired Nex internals", () => {
  for (const app of names) {
    // Partner's historical SQLite harness lives in src, outside the installed entry points.
    for (const dir of ["jobs", "methods", "hooks"]) {
      if (!readdirSync(root(app)).includes(dir)) continue;
      const text = sources(join(root(app), dir));
      const imports = [...text.matchAll(/import type \{([^}]+)\} from "(?:\.\.\/)+nex\/src\/([^"]+)"/g)];
      for (const [, types, path] of imports) {
        const source = read(nex, path.replace(/\.js$/, ".ts"));
        for (const type of types.split(",").map(t => t.trim()).filter(Boolean)) {
          assert.ok(source.includes("export type " + type + " ") ||
            source.includes("export interface " + type + " "), app + " " + type);
        }
      }
      assert.equal(imports.length, [...text.matchAll(/nex\/src\//g)].length, app + "/" + dir);
    }
  }
});
