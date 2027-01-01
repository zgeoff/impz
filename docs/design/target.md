# The target of the impd redesign

The redesign makes impd, the host daemon, extendable and maintainable: you can add a feature, or fix
one, in one place, and a wrong change fails a check. It keeps what impd does today, and changes what
its code stands on.

Agents make most changes to impd, many at a time, and nobody reads every line. An import rule tells
an agent which import is wrong. It doesn't tell the agent where the change belongs. The structure
has to do that.

Only the owner changes this page. When a design disagrees with it, change the design.

## The shape to test

```mermaid
flowchart TB
  callers["API, CLI, MCP server, controller, plugins"]
  features["features: one sealed folder each"]
  services["services: a short, closed list"]
  core["core: an imp's state, definition and life"]
  drivers["drivers: Firecracker, storage, networking"]
  callers -->|public operations| features
  callers -->|public operations| core
  features --> services
  features --> core
  services --> core
  core -->|interfaces| drivers
```

- **The core** alone changes an imp's state. It holds the one definition of an imp, every step of
  its life, the host's memory, and the mechanism of capture, saved files and restore. The checkpoint
  and fork calls that use the mechanism are features. A pinned checkpoint outlives the imp it came
  from.
- **A service** does one job that at least two features use today. It never imports another service,
  apart from exceptions that lint names.
- **A feature** is one folder. It declares what it needs, and never imports another feature.
- **A driver** carries out what the core decides, and decides nothing about an imp's life.

## Claims and their tests

When a design fails a test twice, stop work on it. Record the failure, and take it to the owner.

| Claim                                                         | It passes when                                                                                                                                                                                                                                      |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The core runs an imp's whole life without knowing any feature | a move between hosts works through the core's operations, and no core file names a feature or branches for one                                                                                                                                      |
| Every change to an imp's life survives a crash                | impd is killed before and after each stored write of a checkpoint restore, and after each restart the imp matches its record, and the restore has finished, undone itself or reported its failure                                                   |
| A feature stays in its folder                                 | ~~three agents that know only the repo each make a different change to a feature, and outside its folder touch only the feature list and generated files~~ The owner dropped this trial on 1 January 2027, to finish the rebuild and try it in use. |
| A controller and a plugin need only the public API            | a sketch of each type-checks against the published client, with no import from impd and no hook inside it                                                                                                                                           |
| An imp still wakes in about a tenth of a second               | the median wake on real Firecracker is at most 10% slower than on `v9.0.0-rc.16`, on the same host                                                                                                                                                  |
| The redesign ships as one release                             | hosts upgraded one right after the other from `v9.0.0-rc.16`, the last release before it, each keep a running, a sleeping and a stopped imp, with their checkpoints                                                                                 |

## Decisions

- Change impd in place, one part at a time. Never keep a second impd on a long-lived branch.
- Put new code beside the old code it replaces. New code never imports old code, and the change that
  finishes a part deletes the old path.
- Break public names, the API and stored formats where the design needs it, and update every client
  in the same change. Migrate the state of a running host.
- Hold off new features while the parts move. Let in fixes for what is broken, and security fixes.
- Finish the fake guest first. Test it and the real agent against the same contract.
- Put no plugin hooks inside impd. A plugin declares itself in a manifest, and its reconcilers run
  in the controller.

## Out of scope

- building the controller or the plugin system: the design leaves room for them, and tests that room
  with sketches
- features that impd lacks today
- a rename that no boundary needs

## When a design doesn't answer

Take these in order. The first one that settles the question wins.

1. Start from the cases. Leave out a shape that no feature needs.
2. Keep today's behaviour, unless the design says why not.
3. Move code to the part that owns the decision. Never add a package that bridges two features.
4. Hold the boundary with a type. Where a type can't, use a check that CI runs.
5. Pick the smaller interface.

## Done when

- each feature that impd has today has a sketch against the core, and none needs a rule broken
- each claim has passed its test, or its failure is recorded, or the owner has dropped the test
- each core page has a "Done when" list that a builder can tick
- the tracking issue orders the work, and the plan says what each piece waits for
- a reader who saw only these pages finds no contradiction between them
