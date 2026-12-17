# MoonSleep Commerce Testing

Run the full offline suite from this package root with Node 24.

```sh
npm install --ignore-scripts --no-package-lock
npx --no-install vitest run
```

Validate the package:

```bash
nexus package validate .
```

Before any production canary, the validation ladder in
`docs/validation/shopify-customer-identity.md` must pass against a fresh
MoonSleep PostgreSQL runtime. Start with the smallest representative
customer+Order page and ingest it twice. The second pass must prove no duplicate
Entity, Contact, semantic evidence, Customer Facet, Commerce Order, or line item.

Order/line-item proof must also ingest the exact same page twice. The second
pass must report only idempotent replays, exact canonical customer links, and
unchanged address snapshot hashes.

The service-shaped cleanroom invokes the native app methods through the public
HTTP operation surface and proves first-pass and replay behavior against
PostgreSQL 17 while the continuous job and subscription remain inactive.
The PostgreSQL readback must retain exactly one active Customer Facet and zero
rows in the compatibility-only accepted-Observation receipt table.
It also proves the live topology is exactly two record projectors, twelve
source jobs, one provider-write-disabled paid-order effects job, and three
record-family subscriptions. Customer Records schedule only the identity
projector, while order and line-item Records schedule only the commerce
projector. The effects job has only `jobs.effects.perform` runtime access and
reserves Effects without starting them. Disabled legacy broad subscriptions
are migrated; active or foreign subscriptions fail closed.

Source-job tests must prove that one provider page advances its cursor only
after every Record is durably ingested, that a failed page leaves the cursor
unchanged for an idempotent retry, and that a continued `orders.delta` window
drains sequentially within the same scheduled run.
