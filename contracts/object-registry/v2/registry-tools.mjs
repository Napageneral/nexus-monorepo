#!/usr/bin/env node

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const registryPath = resolve(here, "registry.json");
const compiledPath = resolve(here, "registry.compiled.json");
const identifier = /^[a-z0-9][a-z0-9._-]*$/;
const cardinalities = new Set(["optional_one", "required_one", "optional_many", "required_many"]);

function fail(message) {
  throw new Error(`[canonical-object-registry] ${message}`);
}

function canonicalize(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .filter((key) => value[key] !== undefined)
        .map((key) => [key, canonicalize(value[key])]),
    );
  }
  fail(`canonical JSON does not support ${typeof value}`);
}

function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

function sha256(value) {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function requiredText(value, path) {
  if (typeof value !== "string" || !value.trim()) fail(`${path} must be non-empty`);
  return value.trim();
}

function requiredIdentifier(value, path) {
  const text = requiredText(value, path);
  if (!identifier.test(text)) fail(`${path} must be a lowercase stable identifier`);
  return text;
}

function requiredArray(value, path) {
  if (!Array.isArray(value)) fail(`${path} must be an array`);
  return value;
}

function exactFields(value, allowed, path) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail(`${path} must be an object`);
  }
  for (const field of Object.keys(value)) {
    if (!allowed.includes(field)) fail(`${path}.${field} is not declared by the contract`);
  }
}

function requiredClosedObjectSchema(value, path) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail(`${path} must be a JSON Schema object`);
  }
  if (value.type !== "object" || value.additionalProperties !== false) {
    fail(`${path} must declare a closed object schema`);
  }
}

function rejectForbiddenField(value, path = "$") {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => rejectForbiddenField(entry, `${path}[${index}]`));
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [field, child] of Object.entries(value)) {
    if (field === "kind") fail(`forbidden schema field at ${path}.${field}`);
    rejectForbiddenField(child, `${path}.${field}`);
  }
}

export function compileRegistry(registry) {
  rejectForbiddenField(registry);
  exactFields(registry, ["registry_id", "schema_version", "entries"], "$");
  requiredIdentifier(registry.registry_id, "registry_id");
  if (!/^\d+\.\d+\.\d+$/.test(registry.schema_version ?? "")) {
    fail("schema_version must use semantic version syntax");
  }
  const entries = requiredArray(registry.entries, "entries");
  const byType = new Map();
  const acceptedTerms = new Map();

  for (const entry of entries) {
    const objectTypeId = requiredIdentifier(entry.object_type_id, "entries[].object_type_id");
    if (byType.has(objectTypeId)) fail(`duplicate object type ${objectTypeId}`);
    exactFields(
      entry,
      [
        "object_type_id",
        "names",
        "owner_domain",
        "identity_contract_id",
        "identity_schema",
        "attributes_schema",
        "relationship_slots",
        "accepted_input_terms",
        "search_terms",
        "resolution_binding",
      ],
      objectTypeId,
    );
    exactFields(entry.names, ["singular", "plural"], `${objectTypeId}.names`);
    requiredText(entry.names?.singular, `${objectTypeId}.names.singular`);
    requiredText(entry.names?.plural, `${objectTypeId}.names.plural`);
    requiredIdentifier(entry.owner_domain, `${objectTypeId}.owner_domain`);
    requiredIdentifier(entry.identity_contract_id, `${objectTypeId}.identity_contract_id`);
    requiredIdentifier(entry.resolution_binding, `${objectTypeId}.resolution_binding`);
    requiredClosedObjectSchema(entry.identity_schema, `${objectTypeId}.identity_schema`);
    requiredClosedObjectSchema(entry.attributes_schema, `${objectTypeId}.attributes_schema`);

    const relationshipIds = new Set();
    for (const slot of requiredArray(
      entry.relationship_slots,
      `${objectTypeId}.relationship_slots`,
    )) {
      exactFields(
        slot,
        ["relationship_id", "cardinality", "target_object_type_ids"],
        `${objectTypeId}.relationship_slots[]`,
      );
      const relationshipId = requiredIdentifier(
        slot.relationship_id,
        `${objectTypeId}.relationship_slots[].relationship_id`,
      );
      if (relationshipIds.has(relationshipId)) {
        fail(`duplicate relationship ${objectTypeId}.${relationshipId}`);
      }
      relationshipIds.add(relationshipId);
      if (!cardinalities.has(slot.cardinality)) {
        fail(`${objectTypeId}.${relationshipId} has invalid cardinality`);
      }
      const targets = requiredArray(
        slot.target_object_type_ids,
        `${objectTypeId}.${relationshipId}.target_object_type_ids`,
      );
      if (!targets.length) fail(`${objectTypeId}.${relationshipId} requires a target type`);
      const uniqueTargets = new Set(
        targets.map((target) =>
          requiredIdentifier(target, `${objectTypeId}.${relationshipId}.target_object_type_ids[]`),
        ),
      );
      if (uniqueTargets.size !== targets.length) {
        fail(`${objectTypeId}.${relationshipId} repeats a target type`);
      }
    }

    for (const term of requiredArray(
      entry.accepted_input_terms,
      `${objectTypeId}.accepted_input_terms`,
    )) {
      const normalized = requiredText(term, `${objectTypeId}.accepted_input_terms[]`).toLowerCase();
      if (acceptedTerms.has(normalized)) {
        fail(`accepted input term ${term} is already claimed by ${acceptedTerms.get(normalized)}`);
      }
      acceptedTerms.set(normalized, objectTypeId);
    }
    const searchTerms = requiredArray(entry.search_terms, `${objectTypeId}.search_terms`);
    searchTerms.forEach((term) => requiredText(term, `${objectTypeId}.search_terms[]`));
    if (new Set(searchTerms.map((term) => term.toLowerCase())).size !== searchTerms.length) {
      fail(`${objectTypeId}.search_terms contains duplicates`);
    }
    byType.set(objectTypeId, entry);
  }

  for (const [objectTypeId, entry] of byType) {
    for (const slot of entry.relationship_slots) {
      for (const target of slot.target_object_type_ids) {
        if (!byType.has(target)) {
          fail(`${objectTypeId}.${slot.relationship_id} targets unregistered ${target}`);
        }
      }
    }
  }

  return {
    compiler_contract_id: "nex.canonical-object-registry-compiler.v1",
    registry_digest: sha256(registry),
    registry,
    declarations: entries
      .map((entry) => ({
        object_type_id: entry.object_type_id,
        declaration_sha256: sha256(entry),
      }))
      .sort((left, right) => left.object_type_id.localeCompare(right.object_type_id, "en")),
  };
}

function compileCore(source) {
  // Check keys as well as values, including vocabulary, nested schemas and metadata.
  if (/moonsleep/i.test(JSON.stringify(source))) fail("MoonSleep reference in core");
  const { $schema, ...registry } = source;
  if ($schema !== "./registry.schema.json") fail("unexpected core schema reference");
  const compiled = compileRegistry(registry);
  if (!registry.entries.length) fail("core must declare native objects");
  for (const entry of registry.entries) {
    if (
      !entry.object_type_id.startsWith("nex.") ||
      !entry.owner_domain.startsWith("nex.") ||
      !entry.identity_contract_id.startsWith("nex.") ||
      !["nex.core-graph.native-object-resolver.v1", "nex.channel.native-row-resolver.v1"].includes(
        entry.resolution_binding,
      )
    ) {
      fail(`non-native declaration in core: ${entry.object_type_id}`);
    }
  }
  return compiled;
}

function compileMoonSleep(core, overlay) {
  if (!requiredArray(overlay, "moonsleep.entries.json").length) fail("empty MoonSleep overlay");
  // Registry order is hashed. Validate the complete assembly in one pass so
  // references and accepted input terms share a namespace across both layers.
  const compiled = compileRegistry({
    ...core.registry,
    entries: [...overlay, ...core.registry.entries],
  });
  for (const entry of overlay) {
    if (!entry.object_type_id.startsWith("moonsleep.")) {
      fail(`unexpected MoonSleep overlay type: ${entry.object_type_id}`);
    }
  }
  return compiled;
}

function render(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function runSelfTest(source, overlay, core, compiled) {
  assert.equal(compiled.registry.schema_version, "4.3.0");
  assert.equal(compiled.declarations.length, 41);
  assert.equal(
    compiled.registry_digest,
    "6a71dbce6b86dfb0a4fdf119e56aafa64e596cb4bd8a0e69d08f541b58feb4c9",
  );
  assert.equal(
    createHash("sha256").update(render(compiled)).digest("hex"),
    "1c3fd0f926ce64bddb31a0f9c48a6a8dc0d042d46a1d5490e4051b7c3c77cde8",
  );
  assert.equal(core.declarations.length, 8);
  assert.equal(
    core.registry_digest,
    "70fa9859f7b1f585c17316f06b9223efa84d4de37a373878f520eaa11e1f7f4e",
  );
  assert.doesNotMatch(render(core), /moonsleep/i);
  const second = compileCore(structuredClone(source));
  assert.equal(render(second), render(core));
  assert.equal(render(compileMoonSleep(second, structuredClone(overlay))), render(compiled));

  const conflict = structuredClone(overlay);
  conflict[0].accepted_input_terms.push(
    ` ${source.entries[0].accepted_input_terms[0].toUpperCase()} `,
  );
  assert.throws(() => compileMoonSleep(core, conflict), /already claimed/);

  const leak = structuredClone(source);
  leak.entries[0].search_terms.push("MoonSleep");
  assert.throws(() => compileCore(leak), /MoonSleep reference/);
  assert.throws(() => compileCore({ ...source, entries: overlay }), /MoonSleep reference/);
  const wrongBinding = structuredClone(source);
  wrongBinding.entries[0].resolution_binding = "nex.core-graph.subject-resolver.v1";
  assert.throws(() => compileCore(wrongBinding), /non-native declaration/);

  const invalid = structuredClone(overlay);
  invalid[0].relationship_slots.push(JSON.parse('{"kind":"prohibited"}'));
  assert.throws(() => compileMoonSleep(core, invalid), /forbidden schema field/);
}

const { values: options } = parseArgs({
  options: {
    profile: { type: "string", default: "moonsleep" },
    write: { type: "boolean" },
    "self-test": { type: "boolean" },
  },
});
if (!["core", "moonsleep"].includes(options.profile)) fail("unknown registry profile");
if (options.write && options["self-test"]) fail("--self-test is read-only");

const source = JSON.parse(await readFile(resolve(here, "core.json"), "utf8"));
const core = compileCore(source);
if (options.profile === "core") {
  if (options.write || options["self-test"]) fail("--profile core emits compiled JSON to stdout");
  process.stdout.write(render(core));
} else {
  const overlay = JSON.parse(await readFile(resolve(here, "moonsleep.entries.json"), "utf8"));
  const compiled = compileMoonSleep(core, overlay);
  const outputs = [
    [registryPath, render({ $schema: source.$schema, ...compiled.registry })],
    [compiledPath, render(compiled)],
  ];
  for (const [path, rendered] of outputs) {
    if (options.write) {
      await writeFile(path, rendered, "utf8");
      console.log(`[canonical-object-registry] wrote ${path}`);
    } else if ((await readFile(path, "utf8")) !== rendered) {
      fail(`${path} is stale; run with --write`);
    }
  }
  if (options["self-test"]) {
    runSelfTest(source, overlay, core, compiled);
    console.log("[canonical-object-registry] core and MoonSleep self-test passed");
  } else if (!options.write) {
    console.log(
      `[canonical-object-registry] validated ${compiled.declarations.length} declarations`,
    );
  }
}
