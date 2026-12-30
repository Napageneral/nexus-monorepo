# Nexus Adapter SDK (Go)

This package is the Go runtime SDK for Nex external adapter binaries.

Use it when you are implementing a Go adapter package that needs to:

- expose the canonical adapter CLI operations
- read injected runtime context
- emit canonical `record.ingest`
- implement monitor, backfill, health, setup, and truthful namespaced methods

## Place In The Flow

This SDK is not the source of truth for adapter product behavior.

The correct order is:

1. update canonical specs
2. update this SDK when the shared adapter contract changes
3. update individual adapter packages to consume the new SDK behavior

Canonical references:

- [Package Author Experience](/Users/tyler/nexus/home/projects/nexus/nex/docs/specs/platform/package-author-experience.md)
- [Hosted Package Ownership and Validation Model](/Users/tyler/nexus/home/projects/nexus/nex/docs/specs/platform/hosted-package-ownership-and-validation-model.md)
- [Unified Adapter SDK and Authoring Model](/Users/tyler/nexus/home/projects/nexus/nex/docs/specs/platform/unified-adapter-sdk-and-authoring-model.md)
- [Apps, Adapters, and Method Surfaces](/Users/tyler/nexus/home/projects/nexus/nex/docs/specs/platform/apps-adapters-and-method-surfaces.md)
- [Package Method Catalog and IAM](/Users/tyler/nexus/home/projects/nexus/nex/docs/specs/platform/package-method-catalog-and-iam.md)
- [Adapter Protocol](/Users/tyler/nexus/home/projects/nexus/nex/docs/specs/adapters/adapter-protocol.md)
- [Unified Go Adapter SDK API](/Users/tyler/nexus/home/projects/nexus/packages/adapters/nexus-adapter-sdks/docs/specs/UNIFIED_GO_ADAPTER_SDK_API.md)

## What This SDK Owns

Shared behavior such as:

- `DefineAdapter(...)` and single-source method declaration
- CLI dispatch for adapter operations
- runtime context parsing
- canonical adapter state-root discovery via `NEXUS_ADAPTER_STATE_DIR`
- canonical serve-session output helpers
- `record.ingest` builders
- target parsing and validation helpers for communication-shaped methods
- reusable request/result envelopes for communication-shaped methods
- adapter `methods` declaration on `adapter.info`

It does not own:

- provider-specific field mapping
- provider API behavior
- one adapter package's workplan or validation ladder

## Immutable Record ingestion

`ExternalRecordID` is provider-native object or event identity. It is never a
canonical Nex Record ID. Set `ProviderAccountRef`, `SourceRecordType`, and
`ProviderVersionRef` when the provider supplies that provenance.

Mutable sources must emit a complete snapshot whenever observed state changes.
Call `CompleteProviderSnapshot(exactProviderJSON, additionalEvidence)`, handle its
error, and pass the result through `CompleteProviderSnapshot` on
`MessageRecordOptions`. Nex independently verifies the snapshot and owns canonical
Record identity.

Provider cursors, ETags, and fingerprints remain adapter checkpoint cache. Never
use them as canonical identity or as a substitute for a complete snapshot.

## Validation

When changing this SDK:

1. run its local tests
2. run SDK conformance
3. update affected adapter packages
4. rerun those adapter packages' local and hosted validation ladders

### Retry delay checks

From this directory, run the following checks with the Shopify consumer present.

```sh
go test -race -run 'Retry' ./...
(cd ../../shopify && go test -race -run 'Governor|RetryAfter|PressureDelay' ./...)
```

Numeric SDK inputs use milliseconds. Text numbers use seconds. The result must
fit both an int and a duration in milliseconds. The first and subsequent waits
must respect MaxDelay. Shopify applies its own one-hour acceptance window to
both forms of Retry-After and uses a 30-second fallback outside that window.
The governor tests use temporary state and a loopback server.
