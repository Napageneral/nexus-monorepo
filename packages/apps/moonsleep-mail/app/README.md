# MoonSleep Mail

This is the inert package for T2-PR6. It carries four executable job modules.
Installation registers **zero** mail jobs, schedules or subscriptions. The only
app method is the authenticated, read-only `moonsleep-mail.healthcheck`.
It reports the package contract without querying mail or claiming live coverage.

The existing definitions retain ownership. A worker explicitly pointed at a
module could commit evidence, invoke another job or call a model. No hook
points a worker at one. Run only the [offline checks](TESTING.md).

- [Mail contract](docs/specs/mail.md)
- [Validation evidence](docs/validation/mail.md)
- [Outstanding handoff checks](docs/workplans/ownership.md)
