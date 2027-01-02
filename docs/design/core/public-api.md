# What clients, a controller and plugins see

This page settles how each procedure gets its contract, its access rule and its clients, and what
impd answers so that no client has to work it out.

When a rule about a call lives in the server and again in a client, one of them is forgotten. Here a
procedure is declared once, and the server, the clients and the tests read that declaration. A
controller and a plugin get no second way in: they are clients.

## Declaring a procedure

```ts
// public.ts in the leases feature, with both schemas imported from a sibling file
export const leasesContract = {
  leases: {
    acquire: procedure({
      access: { scope: 'exec', on: 'imp', fields: ['name'] },
      refusals: [], // of its own; every call that names an imp adds the shared ones
      may: ['start'], // adds the codes of a start
      answersWithin: { seconds: 120 },
      whenCallerLeaves: 'goes on',
      canRepeat: true,
      onClaimedImp: 'refused',
    })
      .input(LeaseInputSchema)
      .output(LeaseSchema),
  },
};
```

See [`ProcedureRules`](../../../libs/api/src/public/procedure-rules.ts) for the type of these rules.

- `answersWithin` is the client's limit, in seconds or hours. It isn't the server's: the server
  lifts its idle limit for each procedure with more than 25 seconds, and for each call that names an
  imp or takes `waitSeconds`, because any of them may wait for a turn or a wake.

- A procedure belongs to the part that declares its full path. Two parts can add to `imps`.
  `leases.list` and `imps.list` are distinct. Two declarations of `imps.list` fail generation.
- An input refuses a key that it doesn't know. An output may gain one.
- The declaration has a tool's name and description. A client keeps its own flags and text.

## Generating the client contract

```mermaid
flowchart LR
  source[Feature and service declarations and schemas] --> generator
  generator --> api[Generated contract in libs/api]
  api --> client[Packaged client]
  api --> server[API server]
  parts[Registered parts] --> server
```

- Discover every part under `features/` and `services/` independently of `create-parts.ts`. Use the
  folder name as the part name and reject duplicates across both trees. Require a `public.ts` even
  when the part declares nothing.
- `public.ts` exports the procedures with their input and output schemas, error codes with status
  and data schemas, hook and claim codes, and optional fields of an imp. It marks each error that
  needs a `refusals` handler to tailor the answer to the caller.
- The generator follows imports and re-exports, including types, through the sibling schemas. These
  files can use only one another, shared portable contract primitives and libraries available to
  `libs/api`. Reject an unresolved dependency, a dynamic import or a path into server code or
  another part. Apply the same check to transitive dependencies.
- In folder order the generator copies those modules byte for byte into `libs/api`, preserving local
  imports. It builds the exports, procedure tree, error table, imp schema and owner records from the
  copied declarations so executable refinements run on both sides. The generated modules never
  import their sources in impd. Both sides read the generated contract through `@impz/api`.
- CI [regenerates and compares the output](./features-and-wiring.md#what-you-edit-to-add-a-feature).
  Independently walk the source imports and compare each module with its copy by path and bytes.
  Compare owners, full procedure paths, rules, error codes, statuses and imp fields with the
  exported contract. Within the generated package, check object identity between each copied
  declaration and the schema used at its path for input, output, error data or an imp field. Check
  the whole imp reference against the joined schema. JSON Schema alone misses refinements such as
  the ban on acquiring a lease labelled `hold`.
- The published `@impz/client` bundles the contract. CI installs the packed client outside the
  workspace with only its published dependencies. It imports the client at run time and type-checks
  the README's example, the [controller](../outside/controller.md) and the
  [plugin](../outside/plugin.md) with declaration checking on. Neither the JavaScript nor the type
  declarations may depend on impd, even through another package.

## Answering it

```ts
// in the feature
const procedures = {
  leases: {
    acquire: (input: LeaseInput, call: Call) => acquireLease(call, input),
  },
};
```

The server hands each procedure a [`Call`](../../../services/daemon/src/api/types.ts): the imp's ID,
the caller's rights as a `Check`, a signal, and `answer`, which turns stored work into the answer
below. A call on a grant also gets `byGrant`. One whose `access` names an image gets a check of that
image, and one that names no imp gets a check of the host. A call whose access is `none`, such as a
login, has no caller, and gets an `OpenCall`: what the request says of itself, and a way to set a
cookie. A feature whose answer has an imp takes it from `call.showImp`, which gives the view that
`imps.get` gives this caller. An answer may hold a `Date`: the client gets it as a `Date`.

The API server does the rest for every procedure, in this order:

1. It parses the input.
2. It finds the imp, and asks the [access service](../services/access.md). An imp that the caller
   may not see answers as a missing one.
3. It runs the part's handler if access allows it.
4. It checks the result and turns a refusal into the wire's error.
5. It records the call when the access rule requires it, using the imp found before the handler ran
   or the imp it created. It never waits for the audit write to answer.

By default, skip `read` calls and record successes and failures for other scopes. With
`audit: false`, skip both. With `audit: 'refusals'`, record a failed target lookup or access check
and a handler's `UNAUTHORIZED` or `FORBIDDEN`. Use this mode for `exec.ticket`, `images.addStream`
and `images.buildStream`. The command and image handlers record the work itself.

A filtered list has no single target. For `leases.list`, declare
`{ on: 'any', scope: 'exec', filter: 'name', audit: false }`. The server passes a host call. The
handler [checks the requested placement](../services/access.md#the-decision) when given a name and
filters every row in either case. Declare `NOT_FOUND` for a hidden or missing target. Check that the
filter names an optional input field. Never exempt a write from the audit log.

### Pairing the contract with the parts

Generate one handler type per owner from the procedure tree. Map each full path to a function of its
schema's parsed input and the call type for its access rule. Require the factory's `procedures` to
satisfy this type before widening it to `ApiPart`.

- Declare a whole imp by reference. After joining the fields, use the joined schema's output type as
  `ImpView` in [each call type](../../../services/daemon/src/api/types.ts). Generate the bound
  aliases used in these sketches, such as `Call` for `Call<ImpView>`. Validate the view before
  `showImp` returns it. For stored work, `answer` keeps the result type of the supplied function.
- Require `Promise<Output | Refused>` for the handler, with the exact output type for its path. The
  core can refuse with a code from any part. Before sending a refusal, check its code against this
  path's declared and shared codes. After tailoring it to the caller, require the same code and
  validate its data against that code's schema. Treat any mismatch as an internal error. Only the
  checked codes reach the client's error union.

Before opening a listener, the server compares the generated declarations with the registered parts
by owner. It checks both directions before merging any objects, so a duplicate can't hide an earlier
entry. A mismatch stops startup and names the owner and the offending path, code or field.

- Walk every branch of `procedures` down to the handler. Each full path has exactly one handler on
  the declaring part. Reject a missing or extra path, a branch in place of a handler or a handler on
  another part. The handler's input and result types come from that path's schemas.
- Each error code has one definition, including its status and data schema. Every reference must
  resolve. Several procedures can cite the same code. Compare each part's `hookCodes` by hook and
  its claim codes with its declarations. The keys of `refusals` must match exactly the codes that
  owner marks for a caller-specific answer.
- Each added imp field has one owner and appears once in that part's `impFields.names` with a
  reader. Reject a collision with a core field. Check each returned key and value against that
  owner's schemas before joining the shares. An optional field can be absent from a result.
- Check the full daemon against all services and features, including parts switched off. For the
  server inside impd, select the declarations of the parts it serves. Check the core separately with
  no parts or public procedures.

### What a part gives the server

The server reads `procedures`, `routes` and `refusals` from each part of the feature list. Their
types are in [`api/types.ts`](../../../services/daemon/src/api/types.ts). A refusal in `refusals` is
written again for one caller: leases names the holders that this caller may see.

- A route has either `handle`, which answers a request, or `accept`, which gets a WebSocket as a
  `RouteSocket`. Its `send` waits while the client has 1 MiB unread, so a route keeps no output of
  its own. For a call inside impd, the server joins two ends in memory.
- The server owns both listeners. `public` is the one that the internet may reach, and is off until
  the operator sets its address. It answers the routes that name it and nothing else.
- `RequestFacts` says which listener a request came in on, and a route can't change it. So the
  [access service](../services/access.md) refuses a kind of caller that a listener doesn't take.
- The public listener serves 64 requests at once. 16 more places take only a `DELETE` or a body
  under 4 KiB, so that a cancel gets in when the rest is full. A request past those gets a 503.
- Two parts that declare one path on one listener fail the start.
- A route finds its caller through the access service, as a procedure does. No check runs before it.
- The refusal of a hook, such as `LEASED`, passes through the core with no caller in it. The server
  asks the part that owns the code before it answers.

## Refusals on the wire

One table in the contract maps each code to a status and the shape of its data. One function in the
server reads it.

| Code from                             | On the wire                                                                        |
| ------------------------------------- | ---------------------------------------------------------------------------------- |
| a feature or a service                | the same code, with its data                                                       |
| a claim: whatever its owner gave      | the same code, such as `MOVING` with `retryAfterS`; the owner's folder declares it |
| `NOT_FOUND`                           | the same                                                                           |
| `UNAUTHORIZED`, `FORBIDDEN`           | the same, on every call but one whose access is `none`                             |
| a login or a token that doesn't hold  | `UNAUTHORIZED`                                                                     |
| `BUSY`                                | the same, and the caller may try again                                             |
| `PARKED`                              | the same, with the operation's ID and the message "only remove works on this imp"  |
| `CLAIM_ENDED`, `CLAIM_CHANGED`        | never: only a claim's owner gets them, and answers from its own record             |
| a wait that ends because impd stops   | `SERVICE_UNAVAILABLE`                                                              |
| a start still making room after 60 s  | `SERVICE_UNAVAILABLE`, and the caller may try again                                |
| a code that the procedure didn't list | an internal error, logged with the code; in a test daemon it throws                |

- Every call on an imp may answer `NOT_FOUND`, `BUSY`, `PARKED`, `SERVICE_UNAVAILABLE` and the codes
  of claims. The builder of the contract adds them.
- A call that may start an imp declares `may: ['start']`, and also gets `RAM_BUDGET_EXCEEDED`,
  `DISK_FULL`, `HOST_NEEDS_REBOOT`, `VM_ALIVE`, `START_FAILED` and `HOOK_SILENT`. One that may stop
  an imp gets `VM_ALIVE`, `DISK_FULL`, `IN_USE` and `HOOK_SILENT`. Both get the codes that parts
  list in `hookCodes` for that hook, such as `LEASED` for a stop.
- `START_FAILED` means that the guest never came up, `HOOK_SILENT` that a feature gave no answer in
  10 seconds, and `IN_USE` that an `ifUnused` stop found a use or came before `awakeUntilMs`.
  `openGuest` without a wake answers `INVALID_STATE` when the imp doesn't run.
- A call that gives an imp or a service a name may also answer `CONFLICT` and `NAME_RESERVED`, and
  lists them itself.
- A refusal that names other imps leaves out those that the caller may not see, and counts them.
- On an internal error, the client gets no detail and no ID. To find the error, look in the log of
  the host that answered, at the time of the call.
- The view of an imp is the core's fields and those that each part declares, which are all optional.
- The `message` on the wire is the whole text: what is wrong and what to do. A client prints it, and
  builds no text from the code or the data. The data is for programs.

## Which calls answer when

Every call that changes an imp, its disk or its saved files answers with an operation.

| Kind                                                                                                                                                                                                 | Answers                   | When the caller leaves |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | ---------------------- |
| create, fork, start, wake, sleep, stop, resize or remove an imp; make, restore or remove a checkpoint; make a template; run or check a backup, or restore imps from one; clean up the host's storage | with an operation         | goes on                |
| move an imp                                                                                                                                                                                          | with its own ticket       | goes on                |
| change settings, labels, a lease, a policy, a grant or a token                                                                                                                                       | with the result           | goes on                |
| run a command, add or build an image, follow events or output, wait for an operation                                                                                                                 | as a stream or the result | ends                   |

```ts
const stopped = await client.imps.stop({ name: 'web', waitSeconds: 10 });
// { operationID: '…', state: 'succeeded', result: { name: 'web', state: 'stopped' }, error: null }
```

The type is [`Changed`](../../../services/daemon/src/api/types.ts).

- Without `waitSeconds` the call answers as soon as the work is stored. With it, the call waits up
  to 25 seconds for the end, so a caller in a hurry needs no second request.
- A refusal that comes before any work is stored, such as `LEASED`, is an error and no operation.
- A stop of a stopped imp, a removal of a checkpoint and a change of settings alone are done when
  they answer: the ID is `null`. `imps.update` always gives this answer, since it may start work or
  not.
- The feature runs its work through `operations.begin(startedBy, work)`, which gives the ID of the
  first operation that the work stores, and hands the outcome to `call.answer`. `startedBy` is the
  caller's issuer and subject. Whoever started work may read how it ended, even after the imp has
  gone.
- That operation reads as the whole work does. A wake whose memory doesn't load goes on to a cold
  boot, so its operation is `running` until the boot has ended, and then `succeeded`.
- A fork answers after its copy, since its operation is that of the new imp.
- The same retry key gives the same operation, for 24 hours after it ended.
- Clean-up is stored work of [`features/host-upkeep`](../features/host-upkeep.md), so one that runs
  for minutes is never silent.
- One wait for an operation ends after 60 seconds at most, and the client asks again. Leaving the
  wait never cancels the work. A cancel is its own call, and may answer `TOO_LATE`.
- A client that lost its answer looks for the operation in `operations.list`, by its `impID`. It
  asks soon, because the list gives 1,000 operations at most. The list has no filter by imp. Adding
  one later is no break, because the input would be optional. Work that waits has the state
  `parked`, with the reason, and a wait for it ends at once.

## What impd answers so that clients don't work it out

| Question                                  | Where                                  | Answered by                                                |
| ----------------------------------------- | -------------------------------------- | ---------------------------------------------------------- |
| Which host is this?                       | `system.info`: `moves.issuer`, version | [host identity](../services/host-identity.md)              |
| Would this imp fit here, and if not, why? | `system.fits`                          | [host memory](./host-memory.md), and each part with a rule |
| Could this sleeping imp move there awake? | the refusal of `moves.send`            | [`features/moves`](../features/moves.md)                   |
| What may I do with this imp?              | `allowedActions` on the imp            | [access](../services/access.md) and the imp's state        |
| Why is it awake, or why did it boot cold? | `imps.explain`                         | [`features/imps-api`](../features/imps-api.md)             |
| May I manage this whole host?             | the answer to "who am I"               | [access](../services/access.md)                            |
| What is switched on or set here?          | `system.features`                      | each part's `flags`                                        |

```ts
await client.system.fits({ name: 'web', image: 'tools', memoryMib: 4096, project: 'shop' });
// { fits: true, reasons: [], sleepsOthers: false, freeMemoryMib: 20480, freeDiskBytes: … }
// { fits: false, reasons: […], sleepsOthers: false, freeMemoryMib: 1024, freeDiskBytes: … }
// reasons[0]: { code: 'RAM_BUDGET_EXCEEDED', message: '…', data: {
//   budgetMib: 24576, usedMib: 23552, requestedMib: 4096, … } }
```

- `system.info` has no field `hostID` and no field `name`. The ID is in `moves.issuer`, as
  `host:<ID>`, and a client knows the host by the address that it called. When `missing` lists
  `moves`, that part gave no answer and its facts are left out, so ask again.
- `system.fits` takes the input of a create, except the retry key and the wait. It runs the rules
  that a create runs, reserves nothing and changes nothing. It gives every reason, not only the
  first. A create may still be refused a moment later.
- Placement over several hosts stays with the client: it asks each host, and ranks those that fit.
- `system.features` measures nothing, and lists each part's flags.

## A controller or a plugin that must miss nothing

A small controller of the shop `lanternfish` keeps a table of all its imps on two hosts.

```ts
const { imps, position } = await client.events.snapshot(); // position: { after, logID }
await store.replaceAll(hostID, imps, position);

for await (const event of await client.events.stream(position)) {
  if (event.ev === 'Reset') {
    return startAgain(); // the log was cut past our position, or the database was put back
  }

  await store.apply(hostID, event); // the event and its position in one transaction
}
```

- The server reads the end of the log first and then the imps, so nothing falls between them. A
  change can be in the snapshot and come again as an event, and applying it twice does no harm.
  Until the controller has read those events, its table can show an older state of the imp. After
  any break the controller asks again from its stored position.
- The position has the `logID`, so a host whose database was put back answers `Reset`.
- An event about a change to an imp has the imp as it was then. An event of a part, such as
  `CheckpointAdded`, has the name of the imp and its own fields. Each goes only to a caller who may
  have seen that imp.
- impd never calls a controller, and works the same without one. A plugin acts with a token of its
  own, and finds its imps by label.

## Changing the contract

- A break has a breaking-change title, and changes every client in this repo in the same pull
  request. The old shape goes with it.
- The generated schema of the whole contract is committed, and CI fails when it is stale. A line
  that goes is a break.
- impd and its clients are released together, so the contract carries no older form of a call.
- Fields are spelled `impID` and `operationID` on the wire, as in the code. The client's type is
  `ImpClient`.

## What happens when

| Event                                       | Outcome                                                            |
| ------------------------------------------- | ------------------------------------------------------------------ |
| impd is killed before the commit            | nothing happened, and a repeat does it                             |
| impd is killed after the commit             | the work goes on at the next start; a repeat with the key finds it |
| the caller leaves while it waits for an imp | a call that ends then gives up its place; the others go on         |
| the same create twice at once               | one create, and the same operation for both                        |
| the same key with another request           | refused with `CONFLICT`                                            |
| the caller's token is revoked during a call | the check inside the write refuses, and open streams end           |
| the imp is removed during a call            | `NOT_FOUND`, never an imp that took its name                       |
| a call has a field that impd doesn't know   | it is refused, and names the field                                 |

## What holds each rule

| Rule                                      | Held by                                                                         | It can't see                        |
| ----------------------------------------- | ------------------------------------------------------------------------------- | ----------------------------------- |
| each procedure has all its rules          | a type                                                                          | a rule that is wrong                |
| the audit names the imp of audited calls  | a type wants the `access` rule; a test checks targets and optional list filters | an imp named in free text           |
| each declared procedure is answered       | handler types and a check of full paths by owner at startup                     | a handler that gives a wrong answer |
| a refusal is declared                     | the test daemon throws on another code                                          | a refusal that no test meets        |
| a claimed imp is refused where it says so | one test walks the whole table with a claimed imp                               | a write that skips the core         |
| a long call isn't cut                     | one test keeps each such call silent for longer than the idle limit             | a proxy between client and host     |
| clients use the contract alone            | import checks and an isolated install of the packed client                      | a client that reads the database    |

## Behaviour kept and changed

| Behaviour                                                 | Here                                         | Test                                                             |
| --------------------------------------------------------- | -------------------------------------------- | ---------------------------------------------------------------- |
| every procedure has an access rule                        | kept, with five more rules beside it         | `collect-procedure-access.test.ts`                               |
| each error code has typed data                            | kept; `BUSY` and `PARKED` are new            | `imp-errors.test.ts`                                             |
| a create answers with its operation                       | kept                                         | `create-new-imps.test.ts`                                        |
| other changes of an imp or a checkpoint answer when done  | changed: with an operation, as a create does | the builder writes "it answers a stop with its operation"        |
| server and client each list the long calls                | changed: both read `answersWithin`           | the builder writes "it lets a silent call answer late"           |
| the CLI works out whether a host can take an imp          | dropped, for `system.fits`                   | "it gives every reason that a create would meet"                 |
| the dashboard and the CLI each decide what a state allows | dropped, for `allowedActions`                | the builder writes "it lists the actions that a caller may take" |

## Builder decides

- the names of the generated files and how the generator walks the modules
- the statuses of `BUSY` and `PARKED`, and the wording of each reason in `system.fits`

## Designer's calls and assumptions

- The names `system.fits`, `allowedActions`, `imps.explain`, `START_FAILED`, `HOOK_SILENT` and
  `IN_USE` are new and public. They show what impd already knows, so they pass the target's rule
  against new features. The owner reads the whole list of public names once, before the release.
- `waitSeconds` saves the second request for work that mostly takes under a second. The CLI passes
  25, and then waits on the operation.
- 25 seconds is chosen, below the server's idle limit of 30.
- **Assumed:** oRPC's metadata can hold these rules and reach the client's code. Today's access rule
  does so. When it can't, generate one table from the declarations.

## Done when

Look beside each tick for the check and beside each struck item for the reason. Unticked items
remain open. Each path starts in `services/daemon/src/`, except those in `scripts/` and `libs/`.

- [x] "it has all rules on every procedure" passes, and a procedure without one doesn't compile:
      `it has all rules on every procedure` and `it takes no procedure that leaves out a rule` in
      `libs/api/src/public/procedure.test.ts`
- [x] Two owners contribute to one group and two groups have a `list` call. All calls reach the
      right handler. Removing, adding, duplicating or swapping handlers across owners stops startup:
      `it pairs each full path with its declaring owner before merging the group`,
      `it rejects a $title`, `it rejects a duplicate before merging a later registration` and
      `it rejects two owners that have each other’s handlers` in
      `api/create-procedure-registry.test.ts`
- [x] Generation rejects duplicate paths, codes and fields and an unknown error reference:
      `it rejects %s in the second declaration` in `scripts/generate/generate-public-api.test.ts`.
      Startup rejects a missing, extra or misplaced refusal handler, hook code or field reader:
      `it rejects a $title` and `it rejects a reader from a part declaring no fields` in
      `api/create-procedure-registry.test.ts`
- [x] A reader that returns another owner's field or a value outside its schema fails the check:
      `it discards the whole share for $issue` in `api/make-imp-field-reader.test.ts` and
      `it discards a presenter’s entire share for $issue` in
      `api/collect-imp-field-presenters.test.ts`
- [x] Removing `public.ts` fails discovery: `it refuses a %s folder without a declaration` in
      `scripts/generate/read-part-folders.test.ts`. Skipping a service, feature, nested procedure,
      error or field fails the independent comparison even after regeneration:
      `it leaves no part, procedure, error or imp field of the sources out of the contract` in
      `scripts/generate/generate-public-api.test.ts`
- [x] Source and generated inputs reject `hold` for acquire and renew and accept it for release:
      `it takes the label hold in the %s for a release alone` in `features/leases/public.test.ts`.
      Dropping the refinement or substituting another schema in the output fails CI:
      `it reproduces all committed modules from the full daemon in an empty directory` in
      `scripts/generate/generate-public-api.test.ts`
- [x] The complete acquire and hold handlers type-check without assertions, which the type check and
      the lint rule against assertions prove. Returning a partial imp fails compilation:
      `it binds the parsed input, the access rule and the joined imp answer to each leaf` in
      `api/types.test.ts`
- [x] An undeclared core refusal or invalid error data fails: `it fails internally on $title` in
      `api/create-implementer.test.ts`
- ~~The same fails in the test daemon.~~ Struck, because no part of the daemon gives such a refusal.
  The test above puts a part that does behind the same server code.
- [x] A read, a successful ticket and a lease list leave no audit row:
      `it skips audit on success for %j` in `api/create-implementer.test.ts`,
      `it audits an exec ticket that it refuses up front, and none that it gives` in
      `features/commands/create-commands.test.ts` and
      `it records the imp for a release and leaves the filtered list out of the audit log` in
      `features/leases/public.test.ts`. A refused ticket leaves one, whether access failed up front
      or the credential expired in the handler: the same ticket test,
      `it audits an exec ticket that it refuses because the credential expired during the call` and
      `it audits an exec ticket that it refuses because the token went during the call` in
      `features/commands/create-commands.test.ts`. A lease acquisition leaves one on success and one
      on refusal:
      `it leaves one audit row for a lease that it gives and one for a lease that it refuses` in
      `features/leases/public.test.ts`
- [x] Editing a sibling schema changes the generated contract:
      `it changes the generated contract when a sibling schema changes` in
      `scripts/generate/generate-public-api.test.ts`
- [x] A missing, extra or hand-edited output fails CI, and two clean runs give the same bytes:
      `it generates flag schemas and client messages twice from empty output and drops both with the owner`,
      `it reports a missing %s without recreating it in check mode`,
      `it leaves stale %s unchanged in check mode` and
      `it reproduces all committed modules from the full daemon in an empty directory` in
      `scripts/generate/generate-public-api.test.ts`
- [x] "it refuses each call on a claimed imp that says so" walks the whole contract:
      `it refuses each call on a claimed imp that says so` in `api/create-router.test.ts`
- [x] A silent call with a limit in hours may answer late, for every such call:
      `it lets a silent call answer late for every hour limit` in `api/create-app.test.ts`
- [x] "it answers with the operation before the work ends" and "it answers with the result when the
      work ends within the wait" pass for a start, a wake, a sleep and a stop:
      `it answers a $action with its operation before the work ends` and
      `it answers a $action with the imp when the work ends within the wait` in
      `features/imps-api/create-imps-api.test.ts`
- [x] The same two pass for a removal, a checkpoint and a restore:
      `#imps.remove answers with its operation before the work ends, and the imp goes` and
      `#imps.remove answers once the imp is gone when the work ends within the wait` in
      `features/imps-api/create-imps-api.test.ts`, and
      `#checkpoints.create answers with its operation before the copy ends, and the checkpoint is made`,
      `#checkpoints.create answers with the checkpoint when the copy ends within the wait`,
      `#checkpoints.restore answers with its operation before the work ends, and the disk goes back`
      and `#checkpoints.restore answers with the imp when the work ends within the wait` in
      `features/checkpoints/create-checkpoints.test.ts`
- [x] The same two pass for a template: `it answers with its operation before the work ends` and
      `it answers with the image when the work ends within the wait` in
      `impd/wire-template-deps.test.ts`
- [x] The same two pass for a create and a resize:
      `#imps.create answers with its operation before the imp is made`,
      `#imps.create answers with the imp when it is made within the wait`,
      `#imps.resizeDisk answers with its operation before the disk has grown` and
      `#imps.resizeDisk answers with the larger imp when the disk grows within the wait` in
      `features/imps-api/create-imps-api.test.ts`
- [x] "it answers with the operation before the work ends" and "it answers with the result when the
      work ends within the wait" pass for each call in the first row that stores work, but for a
      fork: the tests of the lines above, with
      `#run answers with its operation before the backup ends, and the backup is made`,
      `#run answers with what it saved when the backup ends within the wait`,
      `#restore answers with its operation before the imp is back, and the imp comes`,
      `#restore answers with what came back when the restore ends within the wait`,
      `#check answers with its operation before the check ends` and
      `#check answers that the check has ended when it ends within the wait` in
      `features/backups/create-backups.test.ts`, and
      `it answers a clean-up with its operation before the work ends` and
      `it answers a clean-up with its report when the work ends within the wait` in
      `features/host-upkeep/create-host-upkeep.test.ts`. A removal of a checkpoint stores none:
      `#checkpoints.remove is done when it answers, and has no operation` in
      `features/checkpoints/create-checkpoints.test.ts`
- [x] A restore goes on when its caller leaves, and a build ends with its caller:
      `it leaves a caller’s restore under its own turn when the request disconnects` in
      `features/checkpoints/create-checkpoints.test.ts` and
      `it stops the builder build of a plain build whose client goes` in `api/run-image-op.test.ts`
- [x] `system.fits` gives every reason that an imp doesn't fit, and a create is then refused for the
      first of them: `it gives every reason that a create would meet` and
      `it gives the reason that a create is then refused for first` in
      `impd/create-fit-answer.test.ts`
- [x] "it misses no change around a snapshot": an imp changes during one, and arrives as an event,
      in `features/events-and-operations/create-event-routes.test.ts`
- [x] A planted route answers only on the listeners that it names:
      `it answers a route on the listeners that it names` in `api/create-part-routes.test.ts`
- [x] A `LEASED` that a hook gave names only the holders that the caller may see:
      `it refuses the owner’s stop of a leased imp with LEASED naming its lease` and
      `it refuses another token’s sleep of a leased imp with LEASED and hides the owner` in
      `features/leases/create-leases.test.ts`
- [x] The packed client loads, and the controller and plugin sketches type-check outside the
      workspace without impd, in `scripts/release/check-client-package.sh`. A planted runtime import
      of impd fails that check, as does a type-only re-export through a sibling schema, in
      `scripts/release/check-client-isolation.sh`. The `release-build` job of `main.yml` runs both.
