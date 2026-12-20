# Canonical vocabulary review

Use Node 24 from the repository root. This optional reader uses only built-in modules.
It never edits files, proposes patches or runs in CI.

```sh
review=packages/scripts/canonical-vocabulary/lint-canonical-vocabulary.mjs
node "$review"                              # tracked changes against HEAD
node "$review" --diff origin/main..HEAD --json
node "$review" --diff origin/main...HEAD --strict
node "$review" api/nex/openapi.yaml packages/apps
node --test packages/scripts/canonical-vocabulary/lint-canonical-vocabulary.test.mjs
```

Run the same script by absolute path from another repository to review its changes.
A two-dot range compares endpoints. Three dots compare the merge base to the right endpoint.
Diff review reads only added lines, including unchanged tokens on edited lines. Use
explicit paths for untracked files or full directories. Avoid scanning private directories.
Traversal skips symlinks, .git, node_modules, this support directory and files with NUL
in the first 8,000 bytes. Input files and Git patches must fit in memory. Patches
larger than 128 MiB fail with an input error.

Normal exit is 0 even with advice. For manual audits, --strict returns 1 when findings
exist. Input errors return 2. JSON contains findings with one-based lines and UTF-16
columns, the matched spelling, term, suggestion, scope and any warning. The suppressed
object counts excluded occurrences once each by the first matching guard. Neither
format includes surrounding source lines.

## How to read a finding

The registry is a byte copy of [MoonSleep draft #8947](https://github.com/caseychuping1/moonsleep-v1/blob/bc010ddd268fe9001c2e01d4b8e685752a9aef7e/scripts/canonical_vocabulary.json)
based on [draft #8922](https://github.com/caseychuping1/moonsleep-v1/pull/8922).
Review the owner’s current policy first. When synchronizing, review changes to the
registry and update the pinned digest and examples together.

| Proposed wording | When it applies |
| --- | --- |
| Channel → Conversation | Communications containers. Preserve provider IDs, release channels, commerce and sales channels. |
| Loop → Task | Open work. Customer Service retains Loop. Only MoonSleep’s native `communication_state` has all four states (`open`, `closed`, `superseded`, `withdrawn`). Nex Loop (Task) states are `open`, `closed` and `superseded`. Nex records `withdrawn` only in `closure_basis.resolution`. Preserve the original evidence and state history. Never infer closure from a source state. |
| Facet definition → Property definition | Versioned configurable schemas. Keep search filters and taxonomy separate. |
| Facet attachment → Property value | Values tied to exact definition versions. Email, file and photo attachments remain separate. |
| Assignment → Allocation | Measured applications to a duty revision. Preserve RBAC, staffing, group membership and experiment assignments. |

The 17 clarifications are human guidance only. The reader recognizes plural, camel,
snake, kebab and spaced spellings, including comments and strings. It checks the
registry’s identifiers, compatibility views, contexts, paths and known methods.
Additional guards cover Nex and umbrella Customer Operations paths and group
membership assignments, plus channel fields in marketplace, fulfillment and creative
calendar and update CLI files. Path guards may hide unrelated uses in those files.

Prefer reviewing added lines. A whole-tree audit also finds generated bindings,
historical migrations, quoted API fields and unrelated senses such as routing
assignments. A lexical match cannot establish intent or permission to rename.
Keep existing storage, wire names, signed payloads, evidence and historical records intact.
