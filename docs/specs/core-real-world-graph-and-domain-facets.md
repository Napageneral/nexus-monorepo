# Nex Core Real-World Graph and Domain Properties

**Status:** CANONICAL
**Last Updated:** 2026-12-20
**Related:** [Canonical Projected Objects](canonical-projected-objects.md), [Shared object registry](../../contracts/object-registry/v1/README.md), [Continuous evidence and review](continuous-evidence-late-arriving-evidence-and-review.md)

---

## Purpose

Nex provides a small universal graph that can absorb records from a business,
project, household, or personal life and preserve a reasonable understanding
of the real world without first knowing every consuming domain.

The core graph owns identities and semantics that are broadly reusable. A
domain extends those objects with versioned properties, owns its genuinely
independent Resources, and assembles registered read projections and
workspaces for human use.

The model has three layers:

1. **Nex core** — universal identities, evidence, interpretations, Tasks, and
   Commitments;
2. **domain extensions** — properties on core objects plus domain-owned Resources
   with independent identity and lifecycle;
3. **workspaces** — purpose-built reads that compose core objects, properties, and
   domain Resources without becoming new authorities.

## Core graph

```mermaid
flowchart LR
    Contact["Contact"] -->|represents| Entity["Entity"]
    Entity -->|participates through Contact| Channel["Conversation"]
    Channel -->|contains| Record["Record"]
    Record --> Revision["Record Revision"]
    Revision --> Episode["Episode"]
    Episode --> FactSet["Fact Set"]
    FactSet --> Observation["Observation"]

    Loop["Task"] -->|awaits contribution from| Entity
    Loop -->|evidenced in| Channel
    Commitment["Commitment"] -->|committed by or to| Entity
    Commitment -->|may concern| Loop

    FacetDefinition["Property definition"] --> FacetAttachment["Property value"]
    FacetAttachment -->|extends| Entity
    FacetAttachment -->|extends| Place["Place"]
    FacetAttachment -->|extends| Loop
    FacetAttachment -->|extends| Commitment

    DomainResource["Domain Resource"] -->|references| Entity
    DomainResource -->|references| Place
    DomainResource -->|may concern| Loop
    DomainResource -->|may satisfy| Commitment

    Observation -->|governs interpreted fields and relationships| FacetAttachment
    Observation -->|governs interpreted fields and relationships| DomainResource
```

The arrows are typed, effective-dated relationships. They are not permission
inheritance. Evidence, semantic acceptance, projection, and external action
remain separate authorities.

## Universal core objects

### Entity

An Entity is an identity-bearing actor: a person, organization, legal body,
software agent, team, or other actor that can participate, own, operate,
communicate, promise, or be responsible.

An Entity is not a catch-all noun for every identifiable thing. A warehouse is
a Place, not an Entity. A shipment is a domain Resource, not an Entity. An
organization operating a warehouse is an Entity related to that Place.

One real actor has one canonical Entity. Customer, supplier, carrier, creator,
lender, employee, and partner semantics do not create duplicate Entities.

### Place

A Place is a durable physical-place identity. It can represent a building,
site, room, dock, warehouse, factory, store, office, or other real-world
location whose identity persists even when its name, address, operator, or use
changes.

Addresses and coordinates describe a Place; they do not define it by
themselves. A Place can be operated by an Entity, contain another Place, host a
domain Resource, or be the location of an event.

### Contact

A Contact is a platform- and account-scoped address or account through which an
Entity is observed or contacted. Several Contacts can resolve to one Entity.
Matching strings are evidence for resolution, never silent authority to merge.

### Conversation

A Conversation (`nex.channel`) is one provider-native container and reply
route. A thread, direct message exchange, or support conversation keeps its
own identity. A combined history displays several Conversations without
merging their participants or reply routes.

### Record and Record Revision

A Record is the stable source-object envelope. A Record Revision is immutable
custody of one exact provider or source revision. Records are evidence, not
business Resources and not accepted interpretations.

### Episode, Fact, Fact Set, and Observation

An Episode is an immutable bounded evidence set. Facts are immutable source-
grounded assertions. A Fact Set seals the exact Facts interpreted together. An
Observation is a versioned interpretation of that sealed input.

Every evidence-derived material field or relationship on a core object, property,
or domain Resource is governed by an accepted Observation. Operational custody
metadata and explicit human-entered configuration remain distinguishable from
interpreted business truth.

### Task

A Task (`nex.loop`) tracks an outstanding contribution, such as an answer,
clarification, decision, or confirmation. One message can raise several
Tasks. A single Task can span Conversations while preserving each native
Conversation and Record. Customer Service calls this work a **Loop**.

A Task records the following information.

- Its stable identity, predecessors, and supersession history
- Who initiated the exchange, who participated, and who is waiting
- Who owes the next contribution and what they need to provide
- The Conversations and exact Record Revisions that support it
- When it opened, its current state, and the evidence for closure
- Typed references to related core objects and domain Resources

Nex stores the state as `open`, `closed`, or `superseded`. When the requester
withdraws the request, the state is `closed` with
`closure_basis.resolution = "withdrawn"`.

Closing a Task establishes that the expected contribution arrived or the
expectation was otherwise resolved. A separate Commitment to ship, pay, or refund
requires its own completion evidence. A Task grants no authority
to act or send a message.

### Commitment

A Commitment is an evidenced promise, accepted responsibility, or policy-
implied duty owed by one Entity to another Entity or defined beneficiary.

A Commitment has:

- a stable identity and explicit supersession history;
- committed-by and committed-to relationships;
- a precise statement of what is owed;
- the basis on which the commitment exists;
- time or condition boundaries;
- active, satisfied, breached, cancelled, or superseded state;
- exact completion evidence requirements; and
- no implicit mutation or provider authority.

A Task and a Commitment may reference each other. Either can exist alone.
Asking a supplier for a shipping date creates a Task. An answer can close
that Task while the supplier's promise to ship remains an active Commitment.
In Customer Service, a customer question can open a Loop and create a
separate response Commitment under the applicable policy.

## Domain properties

### Property definition

A Property definition (`nex.facet_definition`) is a versioned schema owned by
a domain. It specifies the following.

- a stable name, owner, version, and privacy rules;
- the compatible core object or domain Resource classes;
- its typed attributes and relationships;
- validation and required-field rules;
- identity, cardinality, and effective-time semantics;
- evidence and Observation requirements;
- projection and mutation boundaries;
- its renderer/editor contract; and
- its migration rules between definition versions.

Examples include `MoonSleep Supplier`, `MoonSleep Customer`, `MoonSleep
Facility`, `MoonSleep Media Contact`, and `MoonSleep Financing Prospect`.

### Property value

A Property value (`nex.facet_attachment`) binds the values and typed
relationships for one subject to an exact Property definition revision.
Its stable identity includes the definition, subject, domain scope, and slot.
When a slot allows multiple values, each instance has its own identity.

The definition sets cardinality and effective-time rules. Reviewing,
superseding, or withdrawing a value preserves its history and the subject's
identity.

### Role, profile, and interface language

A role such as Supplier describes the business meaning of a property.
A profile summarizes or edits a Property value. The interface contract is
the machine-facing part of the Property definition.

## Domain Resources

A domain creates an independent Resource only when the noun has a stable
identity, lifecycle, and authority that is not merely an extension of a core
object.

The canonical identity, revision, targeting, resolution, projection, and Core
Graph contract for every MoonSleep domain Resource is defined by
[Canonical Projected Objects](canonical-projected-objects.md). Domain ownership
means ownership of vocabulary, schemas, relationships, and projection
semantics; it does not require a per-Resource storage, resolver, or permanent
Projector implementation.

Orders, order lines, packages, fulfillment obligations, purchase orders,
invoices, payments, returns, refunds, carrier incidents, claims, lots, and
inventory positions are valid domain Resources. They reference core Entities,
Places, Tasks, and Commitments and may carry their own properties.

Customer, supplier, partner, lender, creator, media contact, and facility are
normally properties or projections over Entity or Place. A domain must not create a
second person, organization, Place, Conversation, Task, or Commitment merely to
store domain fields.

## Workspaces and projected business nouns

A workspace is a registered read and interaction composition. It may have a
stable route, selection handle, filters, inclusion and closure criteria, and
governed actions. That does not make it a new canonical Resource.

Examples:

- **Organizations** composes Organization Entities, Contacts, Conversations,
  Entity relationships, properties, Places, domain Resources, and evidence.
- **Partners** is a saved Organizations view over partner properties.
- **Customer Issues** selects customer Entities with open Loops, open
  Commitments, or related domain exceptions and gives the result a stable
  projection handle.
- **Customer communications** and **partner communications** are Entity-
  centered histories over native Conversations and Records. Customer Service
  shows Loops and Partner Desk shows Tasks. Both keep Commitments separate.
- **Facilities and Nodes** composes Places carrying Facility properties with
  domain-owned fulfillment-node Resources.

Projection handles support URLs, review receipts, and change history. They do
not own the underlying truth and must resolve back to their exact constituent
objects.

## Identity and alias rules

1. Lookup proceeds from exact object to alias, then to a more general object,
   then to an domain property or Resource, and only then to a new object.
2. Historical names and IDs remain resolvable aliases when they are needed for
   URLs, receipts, evidence, or audit.
3. An alias never creates a second semantic head or mutation authority.
4. Compatibility storage is not required merely because a historical noun
   existed. Preserve only what still has referenced identity, custody, or
   readback value.
5. Unresolved identity equivalence stays explicit and reviewable.

## Relationship rules

- Relationships are typed and declare owner, cardinality, subject slot, target
  class, effective time, and evidence requirements.
- Set-valued relationships include the target identity in their semantic head.
- Single-valued relationships use a stable slot and replace the conclusion
  through Observation supersession.
- A property does not take ownership of the core identity it extends.
- A workspace relationship is navigation until it resolves to a registered
  core, property, or domain relationship contract.
- No relationship grants action authority by implication.

## Non-goals

This model does not:

- turn every noun in product copy into a stored Resource;
- collapse Entity and Place;
- collapse Task and Commitment;
- replace provider Conversations with cross-provider threads;
- duplicate domain Resources inside Nex merely to make the graph uniform;
- require every domain to display the same workspace; or
- grant writes because evidence or an Observation was accepted.

## Canonical decision summary

Nex owns the small universal graph. Domains extend it with properties and retain
their independently meaningful Resources. Workspaces compose both layers for
business use. New corpus extraction targets the core identity or the correct
property or Resource contract from the beginning, while historical business nouns
remain navigable through explicit aliases and projections.
