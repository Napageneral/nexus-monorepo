# MoonSleep Claims

Stage 1 packages five Nex job modules for a later, single-owner transfer. Nothing in this
package registers, replaces, invokes or enables a job during installation or activation.
No package method, schedule, subscription, worker grant or storage is exposed.

The five existing job names are unique in Nex. Registering even an inactive replacement
would collide with an existing definition or change its owner. All lifecycle hooks therefore
validate only the local contract. A failed upgrade leaves the prior definitions, triggers,
serialization, revisions and history unchanged. An uninstall never deletes Core work.

The manifest's `x-claims` section documents inactive candidates and their exact future
permissions. Nex does not enforce this extension. The eventual cutover must apply those
permissions on each revision and prove authorization on the workers. Running a module
directly with a real job context **can** request model work, queue jobs or commit evidence.

- [Contract and authority](docs/specs/claims.md)
- [Local tests](TESTING.md)
- [Validation boundaries](docs/validation/claims.md)
- [Cutover requirements](docs/workplans/handoff.md)
