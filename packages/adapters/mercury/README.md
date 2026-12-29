# Nexus Mercury Adapter

Canonical read-only Mercury adapter for Nex and MoonSleep financial evidence.

The package has two explicit logical connection roles:

- `primary_read` for accounts, balances, transactions, statements and the
  reviewed public read surface;
- `ap_request` for recipient and approval-request reads and a future,
  separately authorized payment-preparation actuator.

The current `0.3.2` build is read-only. It reflects all 72 public operations so
the provider contract is inspectable, but:

- only reviewed public GET operations can reach Mercury;
- all 30 public non-GET operations fail before a network request;
- Mercury's 12 provider-internal Books operations are not reflected;
- card-PAN reveal fails before a network request;
- the `ap_request` credential remains unusable until its Mercury IP whitelist
  is separately repaired.

The proven `primary_read` connection may temporarily shadow recipient and
approval-request GETs. It cannot invoke provider mutations.

## Exact Provider Binding

- registry: `gn5944jmrvahbit`
- OpenAPI: `3.0.0`
- provider API: `1.0.0`
- source SHA-256:
  `73c6d6d9183a930f9411d44ebdacecde4b1c3bdcce558efdfd07160e140e1fc9`
- 84 operations: 72 public, 12 internal

See `api/openapi.lock.json` and
`internal/catalog/operations.catalog.json`.

The package does not redistribute Mercury's provider payload schemas. Its
generated `api/openapi.yaml` is the reviewed Nex package contract containing
the exact 72 public runtime method names, HTTP methods, and paths. The locked
catalog separately retains all 84 provider operation identities and their
public/internal visibility classifications. Internal provider operations and
provider payload schemas are excluded from the installable package contract.
The lockfile binds both projections to the exact upstream provider-document
SHA.

## Build

```bash
mkdir -p ./bin
go build -trimpath -buildvcs=false -o ./bin/mercury-adapter ./cmd/mercury-adapter
go build -trimpath -buildvcs=false -o ./bin/mercury-provenance ./cmd/mercury-provenance
```

## Test

```bash
go test ./... -count=1
go vet ./...
```

The fake-provider suite covers:

- exact method reflection;
- connection-role enforcement;
- zero-call write and sensitive-read rejection;
- path and query encoding;
- bounded pagination;
- 401, 403, 404, 409, 429 and 5xx handling;
- bounded retry;
- binary evidence encoding;
- secret-safe errors;
- base-URL and redirect boundaries;
- deterministic immutable record identity;
- exact capture-receipt binding;
- accounts, transactions, recipients, approval requests and statements;
- deposit and credit-account indexes needed for exact account binding;
- payment, scheduled-payment and attachment snapshot projection;
- incomplete, tampered and inconsistent capture rejection;
- primary/AP role-specific backfill scope.
- exact record metadata persistence across the canonical Nex ingest boundary;
- typed structured facts with exact JSON-pointer evidence locations;
- missing, contradictory and superseding fact resolution;
- deterministic fact and observation replay;
- numeric, boolean and string type-confusion rejection.

## Runtime Context

The adapter uses the normal Nex runtime credential seam. Setup records:

- `connection_role`: `primary_read` or `ap_request`;
- `api_token`: a secret field.

The provider token is never accepted in method payloads, query parameters or
package configuration.

## Method Examples

```bash
./bin/mercury-adapter adapter.info
./bin/mercury-adapter adapter.connections.list
./bin/mercury-adapter adapter.health --connection mercury-primary
./bin/mercury-adapter mercury.api.getAccounts \
  --connection mercury-primary \
  --payload-json '{}'
./bin/mercury-adapter mercury.api.listTransactions \
  --connection mercury-primary \
  --payload-json '{"query":{"start":"2026-01-01","limit":1000},"auto_paginate":true,"max_pages":20}'
```

Successful reads retain exact provider response bytes as either UTF-8 JSON or
base64, plus SHA-256. `records.backfill` and `adapter.monitor.start` now emit
stable provider identities, complete immutable snapshots, and page-level capture receipts.
The companion `mercury-provenance` binary verifies those stored record hashes,
extracts atomic typed facts, resolves current versioned observations, and emits
idempotent parameter objects for Nex `memory.facts.create` and
`memory.elements.create`. The result also emits executable observation
operations: create a first head, get an unchanged head on replay, or update an
existing head to create an immutable successor.

```bash
nexus records list \
  --params '{"platform":"mercury","limit":1000}' \
  --json |
  ./bin/mercury-provenance project
```

Production orchestration provides the explicit resolution timestamp and writes
the emitted memory parameters through the normal Nex runtime API. It also
re-supplies current observations with their `nex_element_id` values so replay
and successor creation remain deterministic. The binary does not connect to
Mercury or mutate Nex by itself.

## Authority

This package has no payment, recipient-create, provider-write, journal, tax,
bank-transfer, distribution or production-cutover authority.

## Polls and immutable evidence

Ship with the Nex Mercury replay change. Every object still reaches ingest.
The writer retains the first capture time of each consecutive state for
Finance and writes a fresh ingest receipt for subsequent observations.
Use the canonical Nex record id for a revision and the provider payload
digest for content. A provider id can cover successive states of an object.

Recipient and approval attachments and their standalone snapshots keep the
file path without the rotating query. To download, use the newest exact page
for that operation and connection, match the parent and attachment id (or
file name, type and occurrence for an id-less attachment), and use its current
URL privately. Re-read through the same permitted GET if expired. The page
receipt still binds every byte, including the original URL.
