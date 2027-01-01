# How features and services plug in

This page settles what a feature or a service declares, what it gets, and how one list joins them.

When a part gets another part through a link that is filled in later, an empty link compiles and
shows only at run time. Here every part gets all it needs when it is made, in one function that
reads from top to bottom. A part has no other way to reach the core, a driver or another part.

For an ordinary change, start with [the feature folder](#what-you-edit-to-add-a-feature). For a new
feature, find its dependencies in the list below. The leases feature needs the common dependencies,
access and the function that appends an event. Call the new feature's factory and put the result in
`named`.

## The list

```ts
// impd/create-parts.ts, which with the files it calls in impd/ is all that imports parts
export const createParts = ({ core, drivers, host, settings, nowMs, log }: PartDeps) => {
  const { imps, transact, openTables } = core;
  const base = { imps, transact, openTables, nowMs, log };

  const grants = createSecretsAndGrants({
    ...base,
    ...drivers.secrets,
    isIdentityOn: drivers.broker.identity !== null,
  });

  const access = createAccess({ ...base, ...drivers.access, ...pickAccessCalls(grants) });

  const policy = createNetworkPolicy({
    ...base,
    adapters: drivers.policy, // nftables on Linux
    settings: settings.policy,
    isGranted: grants.isGranted, // a service's function
    canSee: access.canSee,
  });

  const broker = createCredentialBroker({
    ...base,
    ...drivers.broker,
    appendEvent: core.events.append,
    isGranted: grants.isGranted,
    readCredential: grants.readCredential,
    rejectCredential: grants.rejectCredential,
    listVariables: grants.listVariables,
    followGrants: grants.followGrants,
    pickTunnelAddress: policy.pickTunnelAddress,
    keepsTunnel: policy.keepsTunnel,
    onNarrowed: policy.onNarrowed,
    canSee: access.canSee,
    canSeeRow: access.canSeeRow,
  });

  const programs = createPrograms({ ...base, now: nowMs, openStream: drivers.openStream });

  programs.addSetUp({
    refusal: 'BROKER_NOT_READY',
    whenNone: 'the imp has no grant; grant it a secret first',
    prepare: broker.prepareGuest,
  });

  const commands = createCommands({
    ...base,
    ...drivers.commands,
    access,
    openProgram: programs.openProgram,
    appendEvent: core.events.append,
  });
  const leases = createLeases({ ...base, access, appendEvent: core.events.append });

  const images = createImages({
    ...base,
    files: core.files,
    openHolds: core.openHolds,
    openClaims: core.openClaims,
    adapters: drivers.images,
    settings: settings.images,
    helperNetwork: policy.toValue({ policy: settings.helperPolicy, networks: [] }),
  });

  const watchdog = createWatchdog({
    ...base,
    ...settings.watchdog,
    files: core.files,
    holds: core.openHolds('watchdog'),
    probe: drivers.probe,
  });

  // …every other part, made in the same way
  const named = [images, grants, access, policy, broker, programs, commands, leases, watchdog];

  // the last ones read what every part declares, the other two of them included
  const impsAPI = createImpsAPI({
    ...base,
    access,
    images,
    toNetworkValue: policy.toValue,

    operations: core.operations,
    readDiskUse: core.files.readDiskUse,
    settings: settings.imps,
    parts: named,
  });

  // the server's own code over a list of parts: on a listener, and as a client inside impd
  const server = { ...drivers.http, imps, access, showImp: impsAPI.showImp };
  const inner = [...named, impsAPI];

  const mcp = createMcp({
    ...drivers.mcp,
    nowMs,
    findCaller: access.findCaller,
    openClient: createInnerClient({ ...server, parts: inner }),
  });

  const parts = [...inner, mcp];

  return [...parts, createAPIServer({ ...server, parts })];
};
```

- A part is made after the parts whose functions it takes. A function that is used before it exists
  doesn't compile.
- `host` is what [host identity](../services/host-identity.md) read. The parts that need an issuer
  or a host ID get that one value.
- The list needn't be in the order in which the parts are made. Images, grants and access stand
  first, because [backups](../features/backups.md) puts their host parts back in that order.
- The order of the list is the order of each start-up step, and of each hook but `beforeStop`, which
  asks all parts at the same time. [Start and stop](./start-and-stop.md) uses the reverse to close.
  Nothing else depends on it. The followers of
  [guest activity](../../../services/daemon/src/services/guest-activity/DESIGN.md) have an order of
  their own.
- `commands` declares `openProgram` in its own types and never learns who gives it. In a test, pass
  a function.
- A feature that is switched off stays in the list with its tables. When it stores something, it
  keeps its loops, its recovery and the calls that end or remove what it has, so nothing is
  stranded. One that stores nothing, such as HTTPS, runs nothing. Neither kind opens a listener, and
  both refuse new work with `PRECONDITION_FAILED` and the setting that turns it on.
- The composition root first opens what needs a wait, such as the library of
  [sign-in](../features/sign-in.md#start-background-work-and-stop), and passes it in.
- The API server isn't a feature, so `showImp` isn't a link between two features.
- Services stand in the list as features do, since they may have hooks, a part of the imp's copy and
  loops too.

### When a feature needs what another one has

Two features that are joined change together. Take the first of these that works:

1. **Leave it out.** Idle sleep asks nobody whether an imp may sleep: it tries, and a lease refuses
   in its `beforeStop`.
2. **Let the core carry it.** Checkpoints travel with a move because they are a part of the copy,
   and moves learns only which saved files to send.
3. **Make the shared job a service,** when two features do it today and it names no feature. SSH and
   commands both run a program in a guest, so [programs](../services/programs.md) is a service. A
   service that only passes calls on is no service.
4. **Pass one feature's function to another,** in the feature list. A test counts these, and the
   builder adds the reason beside the count.

Three such links stay. A function that a _service_ gives or takes isn't one: a service names no
feature, so a feature that follows
[guest activity](../../../services/daemon/src/services/guest-activity/DESIGN.md) or adds a set-up to
programs registers with it.

| The link that stays                                                                        | Why                                                                                       |
| ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| forks asks checkpoints for a checkpoint by its name (`findCheckpoint`)                     | the name of a checkpoint is a rule of that feature, and forks needs no other              |
| moves asks tailnet names to let a name go before it answers the other host (`releaseName`) | it must end before the other host hears "moved", and no hook of one host orders two hosts |
| public exposure asks HTTPS to open listeners with a certificate (`openListeners`)          | that is all of HTTPS's job; cut in two, both halves change together                       |

### When two parts need each other

The part that is made first offers a call that registers a listener. Network policy must close the
broker's tunnels when a rule gets narrower, and the broker must ask whether a tunnel is allowed:

```ts
// in features/credential-broker, which is made second and gets the call from the list
deps.onNarrowed(async (impID) => closeTunnels(impID));
```

- Register while the part is made. `onNarrowed` throws once `core.start` has begun.
- The caller waits for each listener. One that throws makes the call answer that the change stands
  and a connection may still be open.

### When one answer has facts from many parts

The view of an imp, host info, the health answer and the metrics join facts from parts that don't
know each other. Each part declares its share on itself, as it declares a hook, and the part that
answers gets the whole list:

```ts
// in leases
const impFields = {
  names: ['leases'], // the fields that leases declares in public.ts
  read: (imps: readonly Imp[], caller: Caller) => readLeaseFields(imps, caller),
};

return { name: 'leases', hooks, procedures, impFields };

// in the imps API, for a list of imps
const shares = await Promise.all(deps.parts.map((part) => part.impFields?.read(imps, caller)));
```

So neither side names the other, and a new part changes no list but the feature list. These parts
read the list, and are made last, in this order: telemetry, backups, the imps API, host upkeep, MCP
and the API server. Each gets the parts that were made before it:

| Reads the list                            | For                                                            |
| ----------------------------------------- | -------------------------------------------------------------- |
| the [imps API](../features/imps-api.md)   | `impFields`, `listAddresses`, `explainAwake`                   |
| [host upkeep](../features/host-upkeep.md) | `readHostInfo`, `listWarnings`, `flags`, `checkFit`, `cleanUp` |
| [telemetry](../features/telemetry.md)     | `listGauges`                                                   |
| [backups](../features/backups.md)         | `hostPart`, which access, secrets and grants, and images have  |
| the [API server](./public-api.md)         | `procedures`, `routes`, `refusals`                             |

- Before serving a request, impd
  [checks each field against its owner](./public-api.md#pairing-the-contract-with-the-parts).
- A share of host info or of a view has 2 seconds. A late or failed one is left out, and the answer
  names it, so one slow part never holds up the others.
- `listWarnings` and `listGauges` answer from memory at once.

## What you edit to add a feature

Each feature or service has one folder in impd. Names must be unique across both lists. Keep the
implementation, tests, settings, migrations and a handwritten `DESIGN.md` in that folder. Its
`public.ts` declares what clients see and imports any schemas it needs from portable files beside
it. A feature with nothing public exports an empty declaration.

- For a new feature, make one registration in `create-parts.ts`, or in `create-guest-parts.ts` when
  the feature works with what runs in a guest. Construct the part with its dependencies and include
  it in the list once. Edit no other shared file by hand.
- To change an existing feature, edit its folder alone. Adding a procedure to it needs no change to
  the list. Keep facts about that feature in its `DESIGN.md`. Shared pages explain the common rules.
- Regenerate the migration list, row types and
  [public API](./public-api.md#generating-the-client-contract). CI regenerates them in an empty
  directory and compares paths and contents with the committed output. It rejects missing, extra or
  changed files. The generator writes no README.

The server and the imps API read the generated contract.

- **The router.** The server reads `procedures`, `routes` and `refusals` from each part in the list.
- **The audit log.** The server takes the imp of a call from the procedure's own
  [`access` rule](./public-api.md#declaring-a-procedure). A procedure without the rule doesn't
  compile. One whose input names an imp, but whose rule doesn't, fails a test that reads every
  input. A [filtered list](./public-api.md#answering-it) declares its optional filter separately.
- **The fields of an imp.** The [imps API](../features/imps-api.md#one-view-from-many-features) asks
  each part for the fields it declares in `public.ts`.

## What a part declares

In impd, each entry of the feature list is a [`Part`](../../../services/daemon/src/impd/types.ts):
its name, hooks, loops and start-up steps. It extends
[`ApiPart`](../../../services/daemon/src/api/types.ts), which has what the API server and the other
joined answers read. A part's share of an imp's copy, its stored operations and its clean-up reach
the core through the composition root. A new part declares only those it uses. The
[overview](../overview.md#writing-a-feature) has a whole feature.

| Declares               | Use it for                              | Where its rules are                                        |
| ---------------------- | --------------------------------------- | ---------------------------------------------------------- |
| `part`                 | what goes with an imp when it is copied | [The imp](./the-imp.md)                                    |
| `hooks`                | the four fixed points in an imp's life  | [Life](./life.md)                                          |
| `openClaims`           | keeping everyone off an imp for days    | [Holding an imp](./holding-an-imp.md)                      |
| `openHolds`            | keeping saved files                     | [Files and checkpoints](./files-and-checkpoints.md)        |
| `openTables`           | rows of its own                         | this page                                                  |
| `operations`           | work that must finish after a crash     | this page                                                  |
| `loops`                | plain timers                            | this page                                                  |
| `beforeImps` to `open` | its place in the start                  | [Start and stop](./start-and-stop.md)                      |
| `procedures`           | what clients call                       | [Public API](./public-api.md)                              |
| `routes`               | plain HTTP paths, such as `/mcp`        | [Public API](./public-api.md#what-a-part-gives-the-server) |
| `refusals`             | what one caller may read in a refusal   | the same                                                   |

## Tables

```ts
const tables = deps.openTables<ParcelTables, 'parcel_rights'>({
  feature: 'parcels', // an invented feature
  own: { parcel_keys: true }, // stays when an imp goes
  perImp: { parcel_rights: 'right' }, // goes with the imp, copied by the part, and can be revoked at any time
  secrets: { parcel_keys: ['value'] }, // left out of a copy of the database
});
```

| Word         | Where    | Meaning                                                                                      |
| ------------ | -------- | -------------------------------------------------------------------------------------------- |
| `'part'`     | `perImp` | the feature's part says what becomes of the rows in each copy                                |
| `'stays'`    | `perImp` | no copy brings them                                                                          |
| `'right'`    | `perImp` | as `'part'`, and `revokeFor` removes a row without the core's leave, also from a claimed imp |
| `true`       | `own`    | the rows name no imp                                                                         |
| `'outlives'` | `own`    | the rows name an imp and must stay when it goes, such as an audit row or a move's ticket     |

- A part with a `'right'` table has a `narrow`: see
  [rights that go on the way](./the-imp.md#rights-that-go-on-the-way).
- Use `'right'` only where a missing row allows less. A row whose absence opens something is a
  `'part'`.
- `put` and `putFor` replace the row with the same primary key.
- Two owners write in one commit when one of them passes its `trx`. A move writes its ticket, and
  the core the imp's claim, in one `transact`. A service offers a call that takes `trx` and the
  `WritableImp`, and writes its own table with them.
- A library that makes and writes tables of its own, such as the one for sign-in, gets
  `openLibraryTables({ feature, tables })`. Only that library's adapter can unwrap the answer.
  Unwrapped with a `trx`, it reads inside that transaction and writes nothing. No table of a library
  names an imp.
- A row about an imp has a foreign key to the imp that cascades, so removing an imp needs no
  feature.
- A read inside `transact` takes its `trx`. One without it throws.

### Migrations

- A migration sits in the folder of the part that owns the table, and changes no other part's
  tables. One that moves rows from one owner to another sits in the core's folder.
- All migrations run in one order, by number, whatever folder they are in. A generated file lists
  them. Put a part's TypeScript migration in its `migrations` folder with the same filename and
  export convention as core migrations. Run `bun run gen:parts` to register either kind.
- Impd replays migration history on an empty database to track the earlier names of a part's tables.
  It checks the changes on the database being migrated as well. A change to another owner's schema
  or a foreign-key violation rolls back the migration.
- impd runs each in one transaction, and checks the foreign keys before it commits. A released one
  never changes.
- To remove a feature, move its migrations to the core's folder and add one that drops its tables.
- impd refuses a database with a migration that it doesn't know, and names both versions.
- `openDatabase` gets the core's migrations and those of the parts in the list, so an empty list
  starts on a new database.
- Each part's row types are generated into its folder.

## Work in the background

| The work                                          | Use                        | After a restart                                    |
| ------------------------------------------------- | -------------------------- | -------------------------------------------------- |
| looks again every so often                        | a loop                     | starts over, one interval after the start          |
| must happen once, though impd dies                | `operations.start`         | goes on from its last step                         |
| puts a cache or a port right after an imp changes | `imps.followImps`          | hears nothing of what it missed, so do a full pass |
| must miss no event                                | `events.read` and `follow` | reads on from the position in its own table        |

- **A loop** waits its interval after the last pass ends, so it never overlaps itself. A pass that
  throws is logged, and the next one runs. Its name is public, because the published test package
  fires a loop by name: today's `idle`, `gc` and the others keep theirs. Work that can't wait for
  the next pass also has a function that the feature calls.
- **Stored work** starts in the transaction that asks for it, with a key and whoever asked. The same
  key gives the first operation again, so a repair loop may ask at every pass. Make it with
  `defineOperation` of `libs/durable`, which gives each step a restart rule and a `run`. Its kind
  and step names are stored: a new release still reads the old ones, or the work is parked.
- **A follower** never reads the imp again to learn what changed: it gets `before` and `after`. Its
  full pass runs in `afterImps`, after it began to follow.
- **An event** commits with the change it tells of, through `events.append(trx, …)`. The core adds
  the imp as it is then. Its own events also have the imp as it was before. A follower stores its
  position in the transaction of the rows that it derived.
- When `events.read` refuses a position, the log was cut past it. Take the end of the log with
  `null`, do a full pass in the same transaction, and store that position.

## Constraints

- A refusal's `message` is the whole text that a caller reads: what is wrong, and what to do about
  it. The feature writes it, and every client prints it as it is. The refusal itself isn't written
  for one caller, and may go to a log, so it leaves out what only some callers may see. `refusals`
  gives the text and the data for one caller.
- A test outside a feature calls it through the API client.
- Every part has a name of its own, which is also its folder's name and the `feature` of each
  `open…` call.
- A part's deps name single calls, such as `Pick<Imps, 'openGuest'>`, never the whole `Core`.
- A part reads no clock, environment or network by itself. Each is a function in its deps.
- A part knows an imp as `Imp`, asks for it with an `Ask` and returns a `Refused`. No part uses the
  older `ImpRecord` or `ImpTarget`, or throws an error to refuse. Each of the three goes with its
  last user.
- A part imports its own files, and what the core and the services offer. The lint rule has no
  exceptions for a part whose folder has come off the old code.
- A hook takes no turn and starts no wake. The core calls it while the imp is held.
- A part never waits for its own loop or its own stored work inside a hook.

## The bottom layer

`platform` is the small layer that everything else stands on: the database, the logs and the config.
It knows nothing about imps, and imports no layer above it.

- Put a rule about an imp with the part that owns it: access, network policy, grants, checkpoints or
  moves. A query that reads one part's tables is that part's too.
- A lint rule fails an import from `platform` of any layer above it. The rule `impz/platform-names`
  fails when `platform` names one of the tables, types or operations of an imp or a part, or a
  command to run on one. It fails an import of a JSON file too, because it can't read the names in
  it. The migrations and the row types that they generate are exempt.

`platform` still holds the old record of an imp, `ImpRecord`, and the files that read and write it.
The schema of its service ports stays with them, because those files parse the column with it. The
[lint config](../../../.oxlintrc.json) names each file under the part that takes it. The file moves
with the last user of the old record or of `ImpTarget`, by
[17.29](../plan.md#17-the-other-folders-and-the-api) at the latest.

## What happens when

| Event                                              | Outcome                                                                                               |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| impd dies between a commit and its followers       | the full pass at the next start puts the caches and ports right                                       |
| impd dies during a loop's pass                     | nothing is stored about it, and the next start waits one interval                                     |
| the transaction that starts stored work rolls back | the work never existed                                                                                |
| a follower throws                                  | it is logged, and the others still hear                                                               |
| an imp is removed while a loop works on it         | the next call answers `NOT_FOUND`                                                                     |
| a feature leaves the list                          | impd refuses to start while its tables exist; with no tables, its claims stay, and the log names each |
| the disk is full                                   | the transaction throws and rolls back, and a loop tries again                                         |

## What holds each boundary

| Boundary                                                 | Held by                                                                                                                                                                               | Example of a fault                                       | It can't see                                 |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | -------------------------------------------- |
| a feature imports no feature, driver or core insides     | `zgeoff/import-zones`, one zone for each folder                                                                                                                                       | a file in `leases` that imports `moves`                  | a function joined in the list                |
| the core imports no feature                              | the import zones                                                                                                                                                                      | a core file that imports `leases`                        | the name of a feature in a string or a field |
| `platform` knows nothing about imps                      | the import zones, and the check of [the bottom layer](#the-bottom-layer)                                                                                                              | a rule about an imp in `platform`                        | the same                                     |
| a service imports no service                             | the same. A folder still on the old code has each of its exceptions named.                                                                                                            | a file in `images` that imports `access`                 | the same                                     |
| only `create-parts.ts` and the files it calls join parts | the same                                                                                                                                                                              | a second file that imports two parts                     | nothing known                                |
| a service has two users                                  | a test that finds, for each service, two other parts that take a function of it or give it one; the composition root's read of host identity counts for each part that gets its value | a service that one feature uses                          | a user that never calls it                   |
| one owner for each table, and none without               | `core.start` throws                                                                                                                                                                   | two parts that open one table; a table that nobody opens | nothing known                                |
| a migration keeps to its part's tables                   | a test compares the schema before and after each one                                                                                                                                  | a migration in `leases` that alters `imps`               | rows that it changes in another table        |
| two migrations never share a number                      | the script that generates the list fails                                                                                                                                              | two files with one number                                | two open branches, until one has merged      |
| a row about an imp goes with the imp                     | `core.start` reads the foreign keys                                                                                                                                                   | a `perImp` table without one                             | an imp ID under another name                 |

## Behaviour kept and changed

| Behaviour                                                       | Here    | Test                                                   |
| --------------------------------------------------------------- | ------- | ------------------------------------------------------ |
| listeners close when an imp's host label changes, before a sync | kept    | `follow-db-writes.test.ts`                             |
| a slot stays taken until every part has let it go               | kept    | `create-slot-leases.test.ts`                           |
| a loop never overlaps itself, and outlives a failed pass        | kept    | `ticker.test.ts`                                       |
| a database from a newer impd is refused                         | kept    | `run-migrations.test.ts`                               |
| a late link answers nothing, or throws, until it is filled      | dropped | none: `createParts` makes every part in one pass       |
| each migration decides whether it needs a transaction           | changed | none: `run-migrations.ts` runs all that are due in one |

## Builder decides

- the names of files beside `public.ts` and `DESIGN.md`, and how the lint zones are written
- the form of the generated list of migrations

## Designer's calls and assumptions

- The three links above are kept, and each was tried against the other ways. Turned down: a service
  for the names of checkpoints, which would only pass calls on.
- One written function joins the parts. A registry that finds them would hide which function goes
  where.
- Migrations keep one numbered order. An order for each part would leave no answer when a foreign
  key crosses two of them.
- **Assumed:** `zgeoff/import-zones` can say "its own folder only" for every folder that matches a
  pattern. Check it first. When it can't, generate one zone for each folder.

## Accepted risks

- A part may ask for more calls than it uses. A reviewer sees it in its deps, and removes them.

## Done when

Look beside each tick for the check. Unticked items remain open. Each path starts in
`services/daemon/src/`.

- [x] "it starts with an empty list": impd on a new database makes, sleeps and wakes an imp with no
      feature: `it starts with an empty list and creates, sleeps and wakes an imp` and
      `it creates, sleeps, wakes, stops, starts, restores and removes an imp with an empty part list`
      in `impd/create-parts.test.ts`
- ~~"it finds no name of a feature in the core": a search of the core's exports, fields and string
  values, its copy paths too, against the folders in `features/`.~~ Struck, because it only judges
  the architecture. The import zones refuse a core file that imports a feature.
- [x] A table with two owners is refused, and so is a table without an owner:
      `it rejects a second owner of a table` and `it requires every table to have a known owner` in
      `core/tables/open-table-catalog.test.ts`
- ~~Three agents who know only the repo make different changes to leases. One adds a procedure with
  a sibling schema. Each diff stays in the leases folder apart from files that clean regeneration
  reproduces byte for byte. None changes `create-parts.ts` or a shared page.~~ The owner dropped
  this trial on 1 January 2027, to finish the rebuild and try it in use.
- ~~In a temporary checkout, remove the leases folder and its registration, and build a daemon and a
  client that work without it.~~ Struck, because it only judges the architecture, like the trial
  above. `it starts with an empty list and creates, sleeps and wakes an imp` in
  `impd/create-parts.test.ts` runs the core with no feature at all, and the tests of
  [commands](../features/commands.md#done-when) and [MCP](../features/mcp.md#done-when) check a
  command on a claimed imp.
- ~~A new test feature adds a table, a procedure, a typed error and an imp field, and changes one
  registration outside its folder.~~ Struck, because it only judges the architecture, like the trial
  above.
- [x] The check for the full daemon compares the names of all feature and service folders with the
      parts in the list. Removing a registration or registering a feature twice fails even for a
      feature with no tables and an empty `public.ts`:
      `it refuses an omitted part even when it has no tables or procedures` and
      `it counts a tableless registration just once` in `impd/require-registered-parts.test.ts`. The
      full daemon's parts match the folders:
      `it registers the exec socket, ticket and file calls as the commands feature` in
      `features/commands/create-commands.test.ts`. One folder is no part, so it is in neither: impd
      reads `host-identity` before it makes a part. The core still runs with an empty list:
      `it starts with an empty list and creates, sleeps and wakes an imp` in
      `impd/create-parts.test.ts`
- ~~"it joins two features only where the page says so": a need of one feature that a named member
  of another feature fills is `findCheckpoint`, `releaseName` or `openListeners`.~~ Struck, because
  it only judges the architecture. Lint refuses an import of one feature from another.
- [x] A start is refused for a field that no part gives, or that two give:
      `it names a declared field with no provider at startup` and
      `it rejects two providers for a declared field at startup` in
      `api/create-procedure-registry.test.ts`
- ~~A test of a feature compares only the fields it is about, so a planted new field on an imp fails
  no other feature's test.~~ Struck, because it judges the tests and nothing that impd does.
- [x] If you import one feature from another, `bun run lint` fails. See `daemon-part-imports`,
      `daemon-part-dependencies` and each feature's allowed imports in
      [the lint rules](../../../.oxlintrc.json).
- ~~"it hands every part its deps when it is made": a test calls each function in each part's needs
  before `core.start`.~~ Struck, because it only judges the architecture. `createParts` makes every
  part in one pass.
- [x] A migration that stops halfway is undone, and the next start runs it again:
      `it matches an uninterrupted upgrade after the worker exits on the $cut reply` in
      `impd/registered-migrations.test.ts`
- [x] "it catches up after a kill": a follower whose event was cut has the right state after the
      next start: `it catches up after a kill between the change of an imp and its follower` in
      `services/wake-proxy/create-wake-proxy.test.ts`
- [x] "it runs stored work once": two passes of a repair loop with one key leave one operation:
      `it runs stored work once when two passes ask for it with one key` in
      `libs/durable/src/reconciler/create-reconciler-runner.test.ts`, at the root of the repo
