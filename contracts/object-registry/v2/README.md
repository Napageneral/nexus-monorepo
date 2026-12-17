# Canonical object registry v2

This is the generative declaration contract for canonical object types. A
complete declaration gives a new projected type the shared Canonical Object
Kernel behavior; an existing owner-backed declaration routes through its owner
at the same resolution seam.

An owner-backed declaration is an import of addressability, not a copy of owner
state. Its attributes, revisions, relationships, and storage remain owned by
the existing domain; the registry carries the stable identity contract,
accepted input language, and shared resolver binding. This applies to native
Nex objects and to already-deployed MoonSleep projections whose canonical IDs
and revision custody must remain stable during incremental convergence.
Runtime owner routing is derived from each declaration's `resolution_binding`;
implementations do not maintain another object-type registry.

The registry contains identity-bearing object types only. It does not contain
candidate nouns, read views, storage tables, receipts, projectors, historical
decoders, compatibility objects, or activation states.

`accepted_input_terms` records exact historical or storage-shaped vocabulary
that projecting agents may interpret as the canonical type. `search_terms`
supports human discovery. Neither creates another object identity or resolver.

Version 1 remains a research and migration input while concepts are classified
and converged one at a time. New canonical registrations use v2.

## Authoring and compilation

Edit `core.json` for the shared registry ID, version and eight native Nex
declarations. Edit `moonsleep.entries.json` for the 33 MoonSleep declarations.
The overlay is an array of declarations from `registry.schema.json#/$defs/declaration`.
The default build places the overlay **before** the native declarations to
preserve the 4.3.0 order. It validates core independently, then checks the
combined namespace for duplicate terms, type IDs and unresolved targets.
NX-P17 applies recursively. The compiler excludes the top-level `$schema`
from canonical hashing, sorts object keys and preserves array order.

Both `registry.json` (Nex generator input) and `registry.compiled.json` are
generated MoonSleep outputs. Keep both checked in. Run these checks from
the umbrella root to compare both files byte for byte and exercise the 4.3.0
digest, isolation, rejection and determinism tests.

```bash
node contracts/object-registry/v2/registry-tools.mjs
node contracts/object-registry/v2/registry-tools.mjs --self-test
```

After editing the inputs, regenerate both MoonSleep files.

```bash
node contracts/object-registry/v2/registry-tools.mjs --write
```

For a blank workspace, validate and compile only `core.json` with the command
below. It writes compiled JSON to stdout and reads no tenant files. It rejects
MoonSleep references anywhere in the input, including schema keys and terms,
and requires Nex identifiers and native resolver bindings. Each installation
uses one compiled registry.

```bash
node contracts/object-registry/v2/registry-tools.mjs --profile core > core.compiled.json
```

Run the generator and formatter from the Nex repository to reproduce the
MoonSleep runtime mirror.

```bash
node scripts/generate-canonical-object-registry.mjs \
  /path/to/umbrella/contracts/object-registry/v2/registry.json \
  src/runtime/domains/objects/canonical-object-registry.generated.ts
pnpm exec oxfmt --write \
  src/runtime/domains/objects/canonical-object-registry.generated.ts
```
