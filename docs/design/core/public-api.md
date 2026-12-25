# What clients, a controller and plugins see

This page settles how each procedure gets its contract, its access rule and its clients, and what
impd answers so that no client has to work it out.

When a rule about a call lives in the server and again in a client, one of them is forgotten. Here a
procedure is declared once, and the server, the clients and the tests read that declaration. A
controller and a plugin get no second way in: they are clients.

## Declaring a procedure

```ts
// libs/api, in the folder named for the feature that answers it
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

The type of these rules is in
[`contract/api/procedure-rules.ts`](../contract/api/procedure-rules.ts).

- `answersWithin` is the client's limit, in seconds or hours. It isn't the server's: the server
  lifts its idle limit for each procedure with more than 25 seconds, and for each call that names an
  imp or takes `waitSeconds`, because any of them may wait for a turn or a wake.

- A procedure belongs to one feature's folder. Several folders may add to one group, such as `imps`.
  Two that declare the same name fail the build.
- An input refuses a key that it doesn't know. An output may gain one.
- The declaration has a tool's name and description. A client keeps its own flags and text.
- The contract is a package that clients import without impd, so a feature's declarations are in a
  folder of its own there, as the [overview](../overview.md#open-questions) says.

## Answering it

```ts
// in the feature
const procedures = {
  leases: {
    acquire: (input: LeaseInput, call: Call) =>
      acquireLease(call.impID, call.by, call.holder, input.ttlSeconds * 1000),
  },
};
```

The server hands each procedure a [`Call`](../contract/api/call.ts): the imp's ID, the caller's
rights as a `Check`, a signal, and `answer`, which turns stored work into the answer below. A call
on a grant also gets `byGrant`. One whose `access` names an image gets a check of that image, and
one that names no imp gets a check of the host. A call whose access is `none`, such as a login, has
no caller, and gets an `OpenCall`: what the request says of itself, and a way to set a cookie. A
feature whose answer has an imp takes it from `call.showImp`, which gives the view that `imps.get`
gives this caller. An answer may hold a `Date`: the client gets it as a `Date`.

The API server does the rest for every procedure, in this order:

1. It parses the input.
2. It finds the imp, and asks the [access service](../services/access.md). An imp that the caller
   may not see answers as a missing one.
3. It runs the feature's function.
4. It turns a refusal into the wire's error.
5. It answers, and then writes the audit row, with the imp that step 2 found.

impd doesn't start when a declared procedure has no answer, or when an answer has no declared
procedure.

### What a part gives the server

The server reads `procedures`, `routes` and `refusals` from each part of the feature list. Their
types are in [`contract/api/api-part.ts`](../contract/api/api-part.ts). A refusal in `refusals` is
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
- An internal error gives the client an ID to find in the log, and no detail.
- The view of an imp is the core's fields and those that each feature's folder declares, which are
  all optional.
- The `message` on the wire is the whole text: what is wrong and what to do. A client prints it, and
  builds no text from the code or the data. The data is for programs.

## Which calls answer when

Every call that changes an imp, its disk or its saved files answers with an operation.

| Kind                                                                                                                                                              | Answers                   | When the caller leaves |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | ---------------------- |
| create, fork, start, wake, sleep, stop, resize or remove an imp; make, restore or remove a checkpoint; make a template; run a backup; clean up the host's storage | with an operation         | goes on                |
| move an imp                                                                                                                                                       | with its own ticket       | goes on                |
| change settings, labels, a lease, a policy, a grant or a token                                                                                                    | with the result           | goes on                |
| run a command, add or build an image, follow events or output, wait for an operation                                                                              | as a stream or the result | ends                   |

```ts
const stopped = await client.imps.stop({ name: 'web', waitSeconds: 10 });
// { operationID: '…', state: 'succeeded', result: { name: 'web', state: 'stopped' }, error: null }
```

The type is [`Changed`](../contract/api/changed.ts).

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
- A fork answers after its copy, since its operation is that of the new imp.
- The same retry key gives the same operation, for 24 hours after it ended.
- Clean-up is stored work of [`features/host-upkeep`](../features/host-upkeep.md), so one that runs
  for minutes is never silent.
- One wait for an operation ends after 60 seconds at most, and the client asks again. Leaving the
  wait never cancels the work. A cancel is its own call, and may answer `TOO_LATE`.
- A client that lost its answer lists the operations of the imp. Work that waits has the state
  `parked`, with the reason, and a wait for it ends at once.

## What impd answers so that clients don't work it out

| Question                                  | Where                                  | Answered by                                                |
| ----------------------------------------- | -------------------------------------- | ---------------------------------------------------------- |
| Which host is this?                       | `system.info`: `hostID`, name, version | [host identity](../services/host-identity.md)              |
| Would this imp fit here, and if not, why? | `system.fits`                          | [host memory](./host-memory.md), and each part with a rule |
| Could this sleeping imp move there awake? | the refusal of `moves.send`            | [`features/moves`](../features/moves.md)                   |
| What may I do with this imp?              | `allowedActions` on the imp            | [access](../services/access.md) and the imp's state        |
| Why is it awake, or why did it boot cold? | `imps.explain`                         | [`features/imps-api`](../features/imps-api.md)             |
| May I manage this whole host?             | the answer to "who am I"               | [access](../services/access.md)                            |
| What is switched on or set here?          | `system.features`                      | each part's `flags`                                        |

```ts
await client.system.fits({ name: 'web', image: 'tools', memoryMib: 4096, project: 'shop' });
// { fits: true, reasons: [], sleepsOthers: false, freeMemoryMib: 20480, freeDiskBytes: … }
// { fits: false, reasons: [{ code: 'RAM_BUDGET_EXCEEDED', message: '…', data: { freeMib: 1024 } }] }
```

- `system.fits` takes the input of a create, except the retry key and the wait. It runs the rules
  that a create runs, reserves nothing and changes nothing. It gives every reason, not only the
  first. A create may still be refused a moment later.
- Placement over several hosts stays with the client: it asks each host, and ranks those that fit.
- `system.features` measures nothing, and lists each part's flags.

## A controller or a plugin that must miss nothing

A small controller of the shop `lanternfish` keeps a table of all its imps on two hosts.

```ts
const { imps, position } = await client.events.snapshot(); // the imps, and the log's end at that moment
await store.replaceAll(hostID, imps, position);

for await (const event of client.events.stream({ after: position })) {
  if (event.ev === 'Reset') {
    return startAgain(); // the log was cut past our position, or the database was put back
  }

  await store.apply(hostID, event); // the event and its position in one transaction
}
```

- The server reads the imps and the end of the log in one transaction, so nothing falls between
  them. After any break the controller asks again from its stored position.
- An event has the imp as it was then, and the core's own events also have it as it was before. It
  goes only to a caller who may have seen that imp.
- impd never calls a controller, and works the same without one. A plugin acts with a token of its
  own, and finds its imps by label.

## Changing the contract

- A break has a breaking-change title, and changes every client in this repo in the same pull
  request. The old shape goes with it.
- The generated schema of the whole contract is committed, and CI fails when it is stale. A line
  that goes is a break.
- impd and its clients are released together, so the contract carries no older form of a call.
- Fields are spelled `impID`, `hostID` and `operationID` on the wire, as in the code. The client's
  type is `ImpClient`.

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

| Rule                                      | Held by                                                                                | It can't see                     |
| ----------------------------------------- | -------------------------------------------------------------------------------------- | -------------------------------- |
| each procedure has all its rules          | a type                                                                                 | a rule that is wrong             |
| the audit names the imp of each call      | a type wants the `access` rule; a test reads every input for a field that names an imp | an imp named in free text        |
| each declared procedure is answered       | a type, and a check at the start                                                       | nothing known                    |
| a refusal is declared                     | the test daemon throws on another code                                                 | a refusal that no test meets     |
| a claimed imp is refused where it says so | one test walks the whole table with a claimed imp                                      | a write that skips the core      |
| a long call isn't cut                     | one test keeps each such call silent for longer than the idle limit                    | a proxy between client and host  |
| clients use the contract alone            | import lint: no client imports impd                                                    | a client that reads the database |

## Behaviour kept and changed

| Behaviour                                                 | Here                                         | Test                                                               |
| --------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------ |
| every procedure has an access rule                        | kept, with five more rules beside it         | `collect-procedure-access.test.ts`                                 |
| each error code has typed data                            | kept; `BUSY` and `PARKED` are new            | `imp-errors.test.ts`                                               |
| a create answers with its operation                       | kept                                         | `create-imp-creates.test.ts`                                       |
| other changes of an imp or a checkpoint answer when done  | changed: with an operation, as a create does | the builder writes "it answers a stop with its operation"          |
| server and client each list the long calls                | changed: both read `answersWithin`           | the builder writes "it lets a silent call answer late"             |
| the CLI works out whether a host can take an imp          | dropped, for `system.fits`                   | the builder writes "it gives every reason that an imp doesn't fit" |
| the dashboard and the CLI each decide what a state allows | dropped, for `allowedActions`                | the builder writes "it lists the actions that a caller may take"   |

## Builder decides

- how the folders of the contract are joined, and what the generated files are called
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

## Build steps

1. Move each group of the contract into its feature's folder. The generated schema stays the same.
2. Add the five other rules to every procedure, with today's behaviour, and let both sides read
   them.
3. Give the calls that change an imp or a checkpoint the `Changed` answer, one group at a time, and
   change every client with it.
4. Add `system.fits` in [step 10 of the route](../route.md#10-host-memory-in-the-core), and
   `allowedActions` and `imps.explain` in step 17. Delete what clients worked out.

## Done when

- [ ] "it has all rules on every procedure" passes, and a procedure without one doesn't compile.
- [ ] "it answers every declared procedure" passes, with a planted one that has no answer.
- [ ] "it refuses each call on a claimed imp that says so" walks the whole contract.
- [ ] "it lets a silent call answer late" passes for each call with a limit in hours.
- [ ] "it answers with the operation before the work ends" and "it answers with the result when the
      work ends within the wait" pass for each call in the first row that stores work, but for a
      fork.
- [ ] "it goes on when the caller leaves" passes for a restore, and "it ends with its caller" for a
      build.
- [ ] "it gives every reason that an imp doesn't fit", and a create is then refused for the first of
      them.
- [ ] "it misses no change around a snapshot": an imp changes during one, and arrives as an event.
- [ ] "it answers a route on the listeners that it names" passes, with a planted route that names
      one and is asked on the other.
- [ ] "it names the holders that a caller may see" passes for a `LEASED` that a hook gave.
- [ ] The controller and plugin sketches type-check against the published client.
