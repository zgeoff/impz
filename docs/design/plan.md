# The order of the work

Assign each of the 140 changes to one agent. Keep impd working after each change. Find here what
waits for what, who owns which files meanwhile, and where work stops until something is measured.
Find what each step changes, migrates and deletes, and the way back, in [the route](./route.md). The
status is in the tracking issue.

```mermaid
flowchart LR
  tests["0 to 2: tests, work that waits"] --> frame["3 to 4: turns, the list, leases"]
  frame --> state["5 to 7: reads, definition, one writer"]
  frame --> early["folders that can move early"]
  state --> life["8 to 9: stored restores, stops, removals"]
  life --> cores["10, 11, 12: memory, files, claims"]
  cores --> create["13 to 14: one create, a whole life in the core"]
  create --> net["15 to 16: network, moves"]
  create --> rest["17: the other folders, the API"]
  early --> rest
  net --> rest
  rest --> clear["18: clear out"]
```

## For the owner: the first five pieces

Only the first changes what a user of impz sees: it ships the fixes that are waiting.

| Piece                            | What it changes for a user                                           |
| -------------------------------- | -------------------------------------------------------------------- |
| 0.1 Empty the queue              | the fixes under way ship in one last release before the freeze       |
| 1.1 The fake guest               | nothing                                                              |
| 1.2 One contract for both guests | nothing; a guest agent that breaks its contract fails a check        |
| 1.3 The kill test                | nothing; each later piece that stores work is tested by killing impd |
| 1.6 The upgrade test             | nothing; no release ships that loses an imp of the release before    |

Finish the fixes already in flight, then freeze feature work. Prove that leases can change in one
folder before moving other features.

## What ships together

Everything ships to the hosts as [one release](./route.md#one-release). Merge each piece when it's
finished, and test its upgrade from `v9.0.0-rc.16` on disposable hosts. Keep the release pull
request open until stage 5 below has passed.

## The five stages

The core comes first, then the features that still stand on the old code, then the rest. So each
feature comes off the old code once, onto a core that is finished. The pieces of a stage start when
the stage before it is done, except the ones named here as free to start.

### Stage 1: the pages

Bring these pages in line with the code and with each other. Tick each "Done when" line that a test
proves today, and name the test.

### Stage 2: the core

Give each set of files one builder at a time. Three pieces come first, side by side, and each row
waits for the row above it.

| Order | Pieces                                                                                                              |
| ----- | ------------------------------------------------------------------------------------------------------------------- |
| 1     | 15.1a one write check, 10.2b charges by VM, 12.2 claims                                                             |
| 2     | 13.1 the one create, after 10.2b; 12.6 then 12.7, after 12.2                                                        |
| 3     | 13.2 disk forks; 13.3 templates and builders; 13.4 then 13.7, both forms of a backup; 13.5 staged moves, after 12.6 |
| 4     | 14.1 memory forks, then 14.3 the end of the second create                                                           |
| 5     | 14.4 starts, with 15.3 the hooks of a start; then 14.5 wakes, sleeps and the matching after a restart               |
| 6     | 14.2 boot templates, then 14.6 only driver code in `vm`                                                             |

10.3 may start any time after 10.2b.

This stage is done when the core alone creates, starts, wakes, sleeps, stops, restores and removes
an imp.

### Stage 3: the features that exist, off the old code

- Finish the pages of [access](./services/access.md) and [programs](./services/programs.md). Their
  pieces, 15.1 and 15.4, merged early. Each page lists its remaining work.
- Take nine features off the old code, side by side with one builder each: 17.32a to 17.32h, and the
  events and operations of 17.22. Each uses the core's one version of an imp, meets its page and
  ends with no exception to the import rule. For moves, 17.32e covers only the trust list and the
  signing key. What 16.1 to 16.4 bring into that folder in stage 4 gets no exception either.
- Clear `platform` in 17.33. A rule whose owner arrives in stage 4 stays named as an exception until
  that piece takes it.

When a "Done when" line needs a piece of stage 4, tick it with that piece.

### Stage 4: the other features

Run the lanes side by side. Inside a lane, take the pieces in the order given.

| Lane                | Pieces                                                                         | Waits for another lane                              |
| ------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------- |
| Grants and network  | 15.2, 15.2b, 15.6, 15.9, 15.7, 15.8                                            | nothing                                             |
| Moves               | 16.1, 16.2, 16.3, 16.4                                                         | 16.2 waits for 15.6                                 |
| Images              | 17.1, 17.2, 17.3, 17.4                                                         | nothing                                             |
| Copies              | 17.5, 17.6, 17.7                                                               | 17.6 waits for 15.2b; 17.7 waits for 15.2b and 17.1 |
| Names and exposure  | 17.8b, 17.10, 17.11                                                            | 17.11 waits for 15.2                                |
| Sign-in             | 17.19, then 17.23 and 17.24                                                    | nothing                                             |
| Each on its own     | 17.17 idle sleep, 17.18 the watchdog, 17.20 telemetry, 17.21 host upkeep       | nothing                                             |
| The API, at the end | 17.25, 17.26, 17.30, 17.27, 17.28, 17.31, each with every client in the change | all of the lanes above                              |

For 15.6 and 15.8, compare the firewall's rules on a disposable host that `v9.0.0-rc.16` has filled.
The suite `chaos` runs only by hand, through the `e2e-chaos` job of the main workflow. Run it for
17.18.

### Stage 5: clear out, prove and ship

1. Delete the old folders and wiring (17.29), then the old stored forms (18.2). Split a piece that
   passes 40 files.
2. Run what [done when](#done-when) asks for, and compare the memory charges with the host's VMs
   over a day.
3. Have one agent that has built none of it check the whole result against these pages. Fix what it
   can prove.
4. Give the owner the results, the accepted risks, what a user notices and the exact steps for each
   host. The owner decides when the hosts are upgraded.

## Rules for a piece

- **One agent, one pull request.** A small piece changes fewer than 10 production files, and a
  medium one up to 40. When a piece grows past 40, split it and add the new piece here.
- **Run the jobs with real VMs** before you merge a piece that touches the life of a VM, its disks
  or a migration. Start the Main workflow on your branch. For a migration,
  `tests="host-image upgrade"` rehearses an upgrade and the way back between two hosts with XFS. The
  job starts from the release in `testing/e2e-harness/release-host.sh`. It then fills a host with
  XFS and one with ZFS, upgrades each and checks what the storage clean-up removes. Rehearse the way
  back on ZFS by hand until the job covers it.
- **Fill a need from today's code.** When a piece needs a function of a service that isn't built
  yet, adapt today's function to the contract's type in `create-parts.ts`, its `trx` and proof
  included. Replace the adapter in the piece that builds the service.
- **Own your files.** Change only the files that your piece owns, and the shared ones below. Never
  run two pieces whose files overlap at the same time: one waits for the other.
- **Start when what you wait for is merged,** and when [your stage](#the-five-stages) has begun.
- **Move first, change after,** in separate commits, as
  [the route](./route.md#new-code-beside-old-code) says.
- **Finish the piece.** In the same change, delete the old path that it replaces, and shorten the
  list of old paths. When you drop a kind of stored work, add it to the list of what
  [an upgrade refuses](./route.md#work-that-is-still-open).
- **Meet the page.** A piece is done when its test below passes, and each line that it covers in the
  "Done when" list of its page is ticked and names its test. Tick a line only when the test proves
  all of it.
- **Keep `DESIGN.md` with the feature.** When you move a feature, write its `DESIGN.md` by hand from
  the original design page. Describe current behaviour in `DESIGN.md`, and take the "Done when" list
  along with its open lines. Keep any other migration work on the original page.
- **Take the contract with you.** When a type from [`contract/`](./contract/) exists in impd, delete
  its file there, and point the pages at the code.
- **Fix the page first.** When the code shows a page to be wrong, fix it in a change of its own, and
  check each piece that builds from it.

### Shared files

Many pieces touch these, so nobody owns them. Change only your own lines, and merge them to `main`
early, in small changes.

| File                                              | Rule                                                             |
| ------------------------------------------------- | ---------------------------------------------------------------- |
| `impd/create-impd*.ts` and `impd/create-parts.ts` | one piece changes one call                                       |
| `.oxlintrc.json`: zones and the list of old paths | delete your rows, and never add one for another piece            |
| the generated lists and types                     | generate them again after a rebase, and never merge them by hand |
| the numbers of migrations                         | take the next free number when you rebase, before the merge      |

### Code to start from

Three branches hold prototypes. Copy what the table names into the piece's own change, and never
merge a branch.

| Piece                       | Branch                    | Take                                                                                 | Still to build                                                       |
| --------------------------- | ------------------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| 1.3                         | `proto/restore-operation` | `build-death-points.ts`, `run-restore-trial.ts`                                      | a trial that isn't about one kind of work                            |
| 2.1                         | `proto/restore-operation` | `libs/durable`: the final step, the refused cancel, unknown work that stays open     | the other rules of the life page, and `parked`                       |
| 2.2 and 2.3                 | `proto/restore-operation` | the lock that lets a removal pass, and the start that keeps the stages of open work  | the same for work of any kind                                        |
| 4.1, 4.4a–c, 4.5a–d and 4.6 | `proto/sealed-leases`     | the lease handlers, portable declarations and refusal messages                       | generated row types and lists generated from declarations            |
| 8.1 and 8.2a                | `proto/restore-operation` | the stages of both disk drivers and the restore prototype                            | the mark that proves a swap, and facts in place of writes to the row |
| 12.1a–12.5, 16.3 and 16.4   | `proto/move-through-core` | the claims, the kill trial for two hosts, and the sender and receiver of a cold move | memory, networks, ZFS, and the names of the paths                    |

## The pieces

Paths are under `services/daemon/src/`, unless they start with another top folder of the repo. A
word in brackets names the part of a folder that a piece owns.

### 0. Clear the way

Work already under way ends first, so nothing old is moved onto new code.

| Piece               | Outcome                                                                                         | Files it owns | Waits for | Size  | Finished when                                                                                |
| ------------------- | ----------------------------------------------------------------------------------------------- | ------------- | --------- | ----- | -------------------------------------------------------------------------------------------- |
| 0.1 Empty the queue | Finish or close the changes already in flight. Keep the three prototype branches for reference. | any           | nothing   | small | Only the design and release pull requests may remain. Ship the last fixes before the freeze. |

### 1. Tests that judge the rest

Build from [the route](./route.md#1-tests-that-judge-the-rest).

| Piece                                        | Outcome                                                                                                                   | Files it owns                                                   | Waits for | Size   | Finished when                                                           |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | --------- | ------ | ----------------------------------------------------------------------- |
| 1.1 The fake guest                           | One fake guest starts with each fake VM, keeps its state through a sleep, and answers every request of the agent protocol | `testing/testing/src/guest`                                     | 0.1       | medium | A test sends each request of the protocol, before and after a sleep     |
| 1.2 One contract for both guests             | One set of cases runs against the fake guest and against the real agent                                                   | `agent/internal/contract`, `testing/testing/src/guest-contract` | 1.1       | medium | A planted difference in either guest fails a case                       |
| 1.3 The kill test                            | A test can end impd before or after each stored write and driver call, and start it again on the same data                | `testing/testing/src/stand-in`, `test-utils/platform`           | 0.1       | medium | It finds a planted fault: a step that writes its row before its disk    |
| 1.4 Guest tests on the fake guest            | The tests of commands, sessions, SSH, copies and services run in process; the stand-ins written by hand go                | `services/daemon/e2e` (guest use), `test-utils/vm`              | 1.2       | medium | Each moved test fails on the fault that its old copy caught             |
| 1.5 Access and proxy tests on the fake guest | The tests of tokens, MCP, connectors and the wake proxy run in process                                                    | `services/daemon/e2e` (access, proxy)                           | 1.2       | medium | The same, for these tests                                               |
| 1.6 The upgrade test                         | A test starts the last release on a data folder, starts this build on it, and goes back again                             | `testing/e2e-harness`, `services/daemon/e2e` (upgrade)          | 0.1       | medium | It fails on a dropped checkpoint row and on a renamed step              |
| 1.7 The wake comparison                      | A script wakes an imp on two builds in turn, and reports the difference and the noise                                     | `scripts/bench`, `.github/workflows/bench.yml`                  | 0.1       | small  | One build against itself shows no difference; a planted 10% delay shows |
| 1.8 The list of old paths                    | Lint refuses a new use of an old path, and CI fails when the list grows                                                   | `scripts/ci`, `.oxlintrc.json` (list of old paths)              | 0.1       | small  | A planted use and a planted row each fail                               |

### 2. Stored work that can wait

Build from [life](./core/life.md), [drivers](./core/drivers.md),
[start-and-stop](./core/start-and-stop.md).

| Piece                               | Outcome                                                                                              | Files it owns                                                                                                                                                        | Waits for | Size   | Finished when                                                            |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | ------ | ------------------------------------------------------------------------ |
| 2.1 Work that waits, in the library | `libs/durable` has the seven rules of the life page                                                  | `libs/durable`                                                                                                                                                       | 0.1       | medium | A test for each of the seven rules, with a kill at each commit           |
| 2.2 Work that waits, in impd        | impd parks work it does not know, keeps everyone but a removal off its imp, and shows it as `parked` | `imps/imps/imp-lock.ts`, `imps/imps/make-reconcile-imps.ts`, `impd/register-reconcilers.ts`, `surface/create-system-routes.ts`, `surface/create-operation-routes.ts` | 2.1, 1.6  | medium | "It parks work of a kind it does not know, and starts everything else"   |
| 2.3 Stages of open work             | Storage reads the open work before it clears anything, and leaves each stage that such work names    | `vm/storage/zfs`, `vm/storage/create-xfs-backend.ts`, `impd/create-impd-storage.ts`                                                                                  | 2.2       | small  | The stage of unknown work is there after a start, on XFS and on real ZFS |

### 3. Turns and uses

Build from [holding-an-imp](./core/holding-an-imp.md).

| Piece                 | Outcome                                                                         | Files it owns                                                                                                      | Waits for                    | Size   | Finished when                                                         |
| --------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------- | ------ | --------------------------------------------------------------------- |
| 3.1 Turns             | `withImp` and `tryWithImp` stand over today's lock, and a nested wait is logged | `core/turns`, `imps/imps/imp-lock.ts`, `imps/imps/lock-free-sleep.ts`                                              | 2.3, 1.3, 1.4, 1.5, 1.7, 1.8 | medium | Two callers, a cancel and a nested wait, on the fake guest            |
| 3.2 Uses              | `openGuest` counts a use before the wake, in one place                          | `core/uses`, `imps/imps/activity-tracker.ts`, `imps/imps/imp-runtime.ts`, `imps/exec`, `network/proxy`, `imps/ssh` | 3.1                          | medium | An idle sleep and a request that meet, in both orders                 |
| 3.3a Held records     | The core checks that a caller still holds the turn for the row it writes        | `core/turns`, `imps` and `imp-ops` (callers that use a held row)                                                   | 3.2                          | medium | A write fails if the turn has ended or the row belongs to another imp |
| 3.3b Callers on turns | Each caller takes a turn. Remove `imp-lock.ts` and `lock-free-sleep.ts`.        | `core/turns`, `imps`, `imp-ops` and `network` (callers of the lock)                                                | 3.3a                         | medium | No caller uses the old lock, and the wake comparison passes           |
| 3.4 The guard throws  | A nested wait throws, outside the two named exemptions                          | `core/turns`                                                                                                       | 3.3b                         | small  | The trial host logged no nested wait                                  |

### 4. The list of parts, with leases

Build from [features-and-wiring](./core/features-and-wiring.md), [public-api](./core/public-api.md),
[leases](./features/leases.md).

| Piece                               | Outcome                                                                                                             | Files it owns                                                                                                                                      | Waits for      | Size   | Finished when                                                                                                                                 |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 4.1 Tables and the proof            | `transact`, `openTables`, `writeImp` and `events` work. Derive row types from the database columns.                 | `core/tables`, `core/write-imp`, `core/events`, `platform/db/open-database.ts`, `scripts/generate`                                                 | 3.1            | medium | The contract's wrong callers fail to compile                                                                                                  |
| 4.2 The trial of the proof          | Network policy, public exposure and both commits of a move are written with the proof, then thrown away             | none kept                                                                                                                                          | 4.1            | small  | A report says that none needed a way round                                                                                                    |
| 4.3 The list of parts               | `createParts` makes each part, and lint seals each folder                                                           | `impd/create-parts.ts`, `impd/create-impd.ts`, `.oxlintrc.json` (zones), `scripts/generate`                                                        | 4.1            | medium | Planted imports fail; impd starts with an empty list                                                                                          |
| 4.4a The client contract            | Generate the contract, owner lists and client groups from each part's declarations                                  | `scripts/generate`, `libs/api`, `adapters/client`                                                                                                  | 4.3            | medium | A procedure without an access rule fails to compile. The check fails if a module copy is missing or a schema changes.                         |
| 4.4b Procedures and refusals        | Match each handler to its declaration before serving calls. Check access and audit the result.                      | `surface/create-router.ts`, `surface/create-implementer.ts`, `surface/require-call-access.ts`, `platform/audit`, `libs/api/src/contract`           | 4.4a           | medium | impd refuses to start if the wrong part registers a handler. A procedure that hides an imp fails a test.                                      |
| 4.4c Routes and limits              | Serve each part's routes. Set client deadlines and lift the server's idle limit for calls that can wait.            | `surface/create-app.ts`, `surface/oauth`, `impd` (listeners), `adapters/client`                                                                    | 4.4b           | medium | impd refuses to start if a route appears twice. A long call can finish before its deadline.                                                   |
| 4.6 Joined answers                  | Combine each part's declarations for imp fields, the imp view, warnings, flags and host facts                       | `imps/imps/imp-presenter.ts`, `surface/create-system-routes.ts`, `libs/api/src/schemas`                                                            | 4.4c           | medium | impd names the late or failed part in the answer and returns the other parts' results. The generated schemas stay the same.                   |
| 4.5a Lease callers                  | Add `canExec` to caller views. Use the joined field reader from 4.6. Generate client flags.                         | `libs/mcp`, `libs/api`, `scripts/generate`, `adapters/client`, `surface`, `api`, `imps/imps`, `features/moves/move-header.ts`                      | 4.6, 4.2, 5.1  | medium | Check [command access](./features/mcp.md#commands-and-their-output). Shared fixtures and old move headers need no lease declaration.          |
| 4.5b Stop hooks                     | Call `beforeStop` for stops, sleeps and moves. Ask each part what a move leaves behind.                             | `imps/imps`, `imp-ops/moves`, `impd`, `surface`, `api`, `identity/auth`                                                                            | 4.5a, 6.1      | medium | A failed stop keeps leases. A forced stop ends only blockers. A move reports live leases and holds through the owner's adapter.               |
| 4.5c Tables, refusals and events    | Read the table owner and column map from each part. Check hook refusals and preserve event views.                   | `libs/api`, `scripts/generate`, `core/tables`, `core/life/stop`, `core/events`, `api`, `impd`, `surface`, `identity/auth`, `imps/imps`             | 4.5b           | medium | Regenerate each part's row types from scratch. A wrong column fails the type check. Reject duplicate owners.                                  |
| 4.5c.1 Caller access                | Bind placement and host checks to the caller and share the stored principal formats.                                | `api`, `surface`, `platform/db`, `identity/auth`, `imps/imps`                                                                                      | 4.5c           | medium | Check visibility, grants on the caller’s own imp and host management after a credential refresh.                                              |
| 4.5c.2 Generated empty groups       | Generate row types for a part that declares only one group of tables.                                               | `scripts/generate`                                                                                                                                 | 4.5c           | small  | Both a part with only its own tables and a part with only per-imp tables pass the type check and lint.                                        |
| 4.5c.3 Public contract checks       | Require optional filters and regenerate all public outputs with the parts.                                          | `scripts/generate`, `package.json`                                                                                                                 | 4.5c.2         | small  | Reject a required filter. Regeneration updates the API and CLI schemas with the contract.                                                     |
| 4.5d [Leases](./features/leases.md) | Move the calls, tables, field, flag and refusals into the leases folder together.                                   | `features/leases`, `imps/imps`, `surface`, `impd`, `platform/db`, `platform/errors`, `identity/auth`, `core/tables`, `libs/api`, `adapters/client` | 4.5c.1, 4.5c.3 | medium | Three agents change a procedure, a field and a refusal. Each edits only the leases folder. Generated files match.                             |
| 4.5e Table cleanup                  | Remove the column checks for legacy tables that no caller declares.                                                 | `core/tables/open-table-catalog.ts`, `core/tables/open-table-core.ts`                                                                              | 4.5d           | small  | Reject a wrong column in a declared table and a physical table with no owner.                                                                 |
| 4.7 A start and a stop with names   | The steps of a start and a stop carry the names on their page, parts get their three places, and signals come first | `impd/impd-startup-steps.ts`, `impd/stop-impd.ts`, `main.ts`, `start-impd.ts`                                                                      | 4.3            | small  | The startup steps match the list on the page except for long work (8.2a) and claims (12.1b). A signal at each step ends startup as documented |

- In 4.5a, check output and cancellation on
  [claimed and parked imps](./core/features-and-wiring.md#done-when). Test a changed ID and loss of
  exec access during a wait. Leave `allowedActions` for 17.25.
- In 4.5b, preserve the existing write order. Use the current lease owner for move reports until
  4.5d. Commit lease changes with the forced stop in 9.1a.
- In 4.5c, move RAM redaction out of the lease holder check. Reject invalid refusal data. Show event
  readers the counts without holder names. Leave the five calls and the lease table with their
  existing owner.
- In 4.5d, remove the old service and refusal handlers. Install the packed client outside the
  workspace and exercise all five calls. Run the
  [omission check](./core/features-and-wiring.md#done-when) on a fresh database, including the
  command checks from 4.5a.

### 5. Reads that change nothing

Build from [holding-an-imp](./core/holding-an-imp.md),
[guest-activity](./services/guest-activity.md).

| Piece                                              | Outcome                                                             | Files it owns                                                                                                              | Waits for | Size   | Finished when                                                       |
| -------------------------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | --------- | ------ | ------------------------------------------------------------------- |
| 5.1 Reads that repair nothing                      | `repairImp` repairs a dead VM, and no list or snapshot does         | `core/repair`, `imps/imps/check-liveness.ts`, `imps/imps` (find, list)                                                     | 4.3, 3.4  | small  | A list of 100 imps, and a snapshot of events, write no row          |
| 5.2 [Guest activity](./services/guest-activity.md) | One service asks each guest, and gives the answer to all who follow | `services/guest-activity`, `imps/imps/imp-runtime.ts`, `imps/imps/resource-sampler.ts`, `imp-ops/idle`, `imp-ops/watchdog` | 5.1, 4.5e | medium | One reading of a guest serves idle sleep, sessions and the watchdog |

### 6. One definition of an imp

Build from [the-imp](./core/the-imp.md).

| Piece                    | Outcome                                                                                                       | Files it owns                                                                  | Waits for | Size   | Finished when                                                |
| ------------------------ | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | --------- | ------ | ------------------------------------------------------------ |
| 6.1 The definition       | One table gives each field of an imp its rule for each copy                                                   | `core/definition`                                                              | 4.3       | medium | A field without a rule fails to compile                      |
| 6.2 One reader of copies | `parseCopy` reads every old form, and the five lists of fields go. 16.4 deletes the reader of the old header. | `imp-ops/imp-import`, `imp-ops/moves`, `imp-ops/backup`, `imp-ops/checkpoints` | 6.1, 3.3b | medium | The header and manifest of each release since 9.0.0 are read |

### 7. One writer of an imp's state

Build from [the-imp](./core/the-imp.md), [life](./core/life.md).

| Piece                 | Outcome                                                                                                    | Files it owns                                                                                                                               | Waits for     | Size   | Finished when                                                                                   |
| --------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------- | ------ | ----------------------------------------------------------------------------------------------- |
| 7.1 The decision      | `decideImpChange` takes facts, and the VM runtime hands it its facts                                       | `core/state`, `platform/db/require-transition.ts`, `vm/runtime`                                                                             | 3.4, 4.3      | medium | A late fact about an old VM changes nothing                                                     |
| 7.2a Followers        | After each commit, deliver the before and after states in order, outside the turn that made the change.    | `core/state`, `platform/db` (event log), `core/events`                                                                                      | 7.1, 6.2, 5.1 | medium | Followers see both states in order and hear nothing on rollback.                                |
| 7.2b The last writers | Move the remaining state changes into the core. Record a host kernel fault in the commit that ends the VM. | `core/state`, `imps/imps` (wake, sleep, boot, reconcile, liveness), `imp-ops/checkpoints`, `imp-ops/moves` (warm moves), `core/life/remove` | 7.2a, 4.5e    | medium | One file updates the state. The wake comparison passes.                                         |
| 7.3a Disk             | Wrap XFS and ZFS behind `DiskDriver`                                                                       | `core/drivers/disk`, `drivers/disk`, `vm/storage`                                                                                           | 7.2b          | medium | `captureDisk` finishes during a long removal.                                                   |
| 7.4a Network          | Wrap Linux devices behind `NetworkDriver`                                                                  | `core/drivers/network`, `drivers/network`, `host-net/leases`, `imps/imps/imp-context.ts` and `imps/imps/imp-service.ts` (network wiring)    | 7.2b          | medium | A shut namespace blocks traffic. A host tap refuses a claim that requires isolation.            |
| 7.3b VM               | Wrap Firecracker behind `VmDriver`                                                                         | `core/drivers/vm`, `drivers/vm`, `vm/runtime`, `vm/backends/firecracker` (VM processes)                                                     | 7.3a, 7.4a    | medium | `listVMs` finds a VM whose launch was interrupted. Nothing boots on a surviving VM's disk.      |
| 7.4b Host             | Wrap Linux readings and limits behind `HostDriver`                                                         | `core/drivers/host`, `drivers/host`, `vm/host`, `vm/backends/firecracker` (cgroups and readings), `imps/imps` (sampling and kernel faults)  | 7.4a, 5.2     | medium | The driver returns no reading for a reused process ID and reports any failure to apply a limit. |

For each [driver](./core/drivers.md), declare the full [contract](./contract/core/) in the core.
Wire existing operations through the driver without changing behaviour. In the adapter's type,
include only the calls it implements. Never fill a gap with a stub, a cast or a claim that the
backend lacks a capability.

- In 7.3a, check that the disk adapter receives every live name and pin before removal. Include
  older checkpoints, images, templates, move replay disks and open work. Verify that each survives
  cleanup. Keep the existing cleanup until holds cover all of them.
- In 7.4a, move network construction to the composition root and pass the network into the imp
  service. On legacy host taps, continue to refuse claims that require a shut network. Test that
  refusal on a host tap and its stand-in.
- Test both opening and shutting a lease on a network namespace and its stand-in. In each case, kill
  impd between the [lease write and device change](./core/drivers.md#the-network-driver). After
  restart and `restoreAll`, verify that no guest packets get through.
- In 7.4a, own the attachment data, including the saved guest link and device ownership across
  restarts. In 7.3b, own changes to the VM process index. In 7.4b, read the existing VM process
  index and use the attachment from 7.4a.
- For each driver, test the [import rules](./core/drivers.md#where-the-types-live) with forbidden
  imports.

Write one suite per driver. Run the same cases with separate fixtures for the stand-in and each real
backend. Run XFS on a reflink filesystem, ZFS on a pool, Firecracker on KVM and the Linux suites
with real devices and cgroups.

Repeat each supported call with the same IDs. Kill impd before and after the effect, restart over
the same resources and check the [result on replay](./core/drivers.md#every-call-may-come-twice).

From 8.1 on, update the adapter and its suite in the same piece that adds each call. Finish restore
stages and swaps in 8.1, stored growth in 9.2 and memory admission and charging in 10.1–10.2b.
Finish saved files and streams in 11.1c, checkpoint capture in 11.2 and cleanup by holds in 12.7.
Move templates behind the driver in 14.2 and lease management into the core in 15.3. Before removing
the old wiring in 17.29, check all four interfaces in full against the
[driver requirements](./core/drivers.md#done-when).

### 8. Checkpoint restore as stored work

Build from [the five restore steps](./core/life.md#a-restore-killed-anywhere),
[the disk driver](./core/drivers.md#the-disk-driver) and
[the identity on a disk](./core/files-and-checkpoints.md#whose-identity-a-disk-holds).

Run 8.2a and 8.2b in parallel only while they own separate files. Keep public requests on the
existing path until 8.2c. Hand the checkpoint service, VM hooks and disk adapters to 8.2c after both
merge.

Until 17.27, a restore returns an imp. In 8.2c, authorized callers find the `imp.restore` entry for
their imp in `operations.list` and use its ID to follow or cancel it.

| Piece                                     | Outcome                                                                                                                                                                                              | Files it owns                                                                                                                                       | Waits for            | Size   | Finished when                                                                                                                                                                                                    |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 8.1 Stages named for their work           | Use `op-<operationID>` for the replacement and `old-<operationID>` for the retired disk. Both drivers keep open stages and prove the swap by its mark.                                               | `vm/storage/zfs`, `vm/storage/create-xfs-backend.ts`, `vm/storage/storage-backend.ts`                                                               | 7.3a                 | medium | All [swap cases](./core/drivers.md#the-disk-driver) pass, including a failed rename and a disk named by another host. Old stages follow the old rule.                                                            |
| 8.2a Recover a stored restore             | At startup, take the imp's turn and resume `imp.restore` in the background. Measure from the stored start time. Commit swap and its facts together. Commit undo facts with `undone_at`.              | `core/life/restore`, `core/state`, `imps/imps`, `vm/runtime`, `impd/impd-startup-steps.ts`, `libs/durable` (undo)                                   | 8.1, 7.3b, 4.5e, 4.7 | medium | Queue restores in tests. Interrupt recovery and undo, check retry timing and parking, and cancel on either side of the start of `swap`. Recover each child boot before its parent, including a boot during undo. |
| 8.2b Keep the identity of each checkpoint | Carry the original imp ID and pending reset flag from each capture in optional metadata through fetches, moves and backups.                                                                          | `imp-ops/checkpoints`, `platform/db/checkpoint-record.ts`, `features/moves/move-header.ts`, `imp-ops/moves`, `imp-ops/backup`, `imp-ops/imp-import` | 8.1, 7.3b, 4.5e, 4.7 | medium | Test old and new readers. Replay fixtures from before and after the first reset under a new owner. Keep both values without a migration or rewriting old artifacts.                                              |
| 8.2c Start and follow a restore           | In the checkpoint handler, check the disk with `readPartState(storageKey, 'disk')`. Queue the restore with its identity decision. Delete the callback path and keep startup recovery for old stages. | `imp-ops/checkpoints`, `surface`, `libs/api`, `imps/imps`, `vm/runtime`, `vm/storage`, `testing/testing`, `testing/e2e-harness`                     | 8.2a, 8.2b           | medium | Return `FILES_MISSING` before queuing if the files are gone. Refuse late cancellation with `TOO_LATE`.                                                                                                           |

The callback can replace a disk without updating the pending reset flag. In 8.2b, restore a
checkpoint from before the first reset and take another before boot. Check that the new checkpoint
claims no identity. Start recording both values on local captures only when 8.2c replaces the
callback.

In 8.2c, kill impd at each stored write and driver call on real XFS and ZFS. Repeat with a second
kill during recovery or undo. Try cancellation at every point and repeat with a failed boot. Check
the [failure cases](./core/life.md#a-restore-killed-anywhere), the disk, the imp record, the guest's
identity and the child operations. Include the gap between ZFS renames.

With a restore open on each backend, roll back only the image to `v9.0.0-rc.16`, the first release
with the recovery protections from step 2. Check that impd parks the restore, keeps the stages and
recovers known children. Upgrade again and finish the restore without launching a second VM.

### 9. Stops, restarts, growth and removals as stored work

Build from [life](./core/life.md) and [start-and-stop](./core/start-and-stop.md).

Ship 9.1a and 9.1b together in the [one release](./route.md#one-release). Keep the current stop and
sleep responses until 17.26. After 9.1a merges, hand the shared VM and recovery files to 9.1b.

In 9.1a, keep recovering existing `vm.sleep` operations. Give forced sleeps with required hook
writes a distinct operation kind so `v9.0.0-rc.16` parks them on rollback. Interrupt a forced sleep
during its commit, roll back the image, then upgrade. Check that recovery commits the sleep and
lease releases together, once.

For a move, record the undo before staging checkpoint history. Stop a running imp under the move's
existing turn. Then replace the undo record before marking the imp as `sending`. Recover an
interrupted stop before undoing the move. If the move fails after the stop,
[leave the source stopped](./features/moves.md#what-a-caller-gets).

In 9.1b, use the existing watchdog snapshot path. Run the snapshot as a child of `imp.restart` and
recover it before continuing the restart. Keep leases even when the watchdog has to kill the VM. Add
no public restart command.

In 9.3, resume interrupted removals without another request. Use `imp.remove` for ordinary removals
and removals by ID or move ticket. Keep each entry point's checks. Refuse parked work on both
internal paths. An ordinary removal resumes a retryable removal or ends
[other parked work](./core/life.md#parked-work). A create still undoes its own work.

Removal cancels nothing and cannot be cancelled. For a parked removal, `operations.cancel` still
returns the operation unchanged. Until 17.30, keep the current operation visibility and return `{}`
only after removal succeeds.

At [startup](./core/start-and-stop.md#start), skip matching and repair for each imp with an open
removal, even when parked. Protect every VM ID in the removal from the orphan sweep, including a
parked restore's child VM. Keep each live VM's memory charge.

Start deferred removals in the background before moves take the remaining deferred work. Hold each
imp's turn until removal ends or parks. On retry, take the turn again and resume the same removal,
including for a staged move.

For an imp that never booted, interrupt removal just after `network` commits. Check that startup
does not recreate the released slot lease. The imp's row reserves the slot until deletion. Then
reuse the slot and check that another restart leaves the new owner's lease and network intact.

Apply the [optional removal hooks](./core/life.md#the-hooks-around-a-change) with `to: 'gone'`.
Leave `afterSlotFreed` for 15.3. Include the removal guards in `core/turns` and `surface` and the
restart test in `e2e` and `testing/e2e-harness` in 9.3.

Keep the stored inputs readable by `v9.0.0-rc.16`. Preserve its step order and final `stop` step.

1. Recover an open removal from that release.
2. Interrupt a new removal after the VM stops and roll back only the image. Check that the old
   release reads the slot and VM IDs and finishes the removal without the new optional hooks or list
   of restore stages.
3. Upgrade again. Check for one `ImpRemoved` event and intact pinned checkpoints. Check that startup
   leaves no temporary restore stages from finished work.

| Piece                                | Outcome                                                                                                                                                    | Files it owns                                                                                                                                | Waits for | Size   | Finished when                                                                                                                                                                                                    |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | --------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 9.1a Stops and forced lease releases | Store `imp.stop`. For forced stops and sleeps, commit [required hook writes](./core/life.md#the-hooks-around-a-change) with the state and step completion. | `core/life/stop`, `features/leases`, `imps/imps`, `imp-ops/moves` (halt), `vm/runtime` (sleep), `impd` (recovery), `libs/durable` (recovery) | 8.2c, 5.2 | medium | Pass the kill tests for stops and forced sleeps. Retry a missing or failed required write even after the VM is gone. Park after three failed attempts. On recovery, release blocking leases once and keep holds. |
| 9.1b Watchdog restarts               | Store `imp.restart` before the watchdog stops the VM or takes a snapshot. Capture itself can stop the VM.                                                  | `core/life/restart`, `core/life/stop`, `imps/imps`, `imp-ops/watchdog`, `vm/runtime` (capture and boot), `impd` (recovery)                   | 9.1a      | medium | Pass the restart kill test through capture, stop and child boot. If the old VM survives, record the failure and never launch a second VM.                                                                        |
| 9.2 Growth, and disks that match     | Store [disk growth](./core/life.md#disk-growth). At startup, compare each settled imp's disk with its row.                                                 | `core/life/grow`, `core/state`, `imps/imps` (resize, wake and recovery), `impd` (recovery), `vm/storage`                                     | 9.1b      | medium | Pass the growth kill test. Correct stale sizes in both directions. Preserve sleeping memory, defer unsafe fits and skip imps with open work or staged moves.                                                     |
| 9.3 Removals                         | Resume interrupted removals under their turns.                                                                                                             | `core/life/remove`, `core/life/stop`, `features/leases`, `imps/imps`, `impd`, `vm/runtime` (held VMs), `host-net/leases` (repair)            | 9.2       | medium | Kill at each step. Check that successful hook writes commit once with deletion. Test slot reuse and a parked restore's child VM. Run the [restart test](#where-work-stops).                                      |

**After 9.3 merges and passes the [restart trial](#where-work-stops)**, give 11.1a the schema,
migration list and imp row readers first. When 11.1a lands, hand them to 12.1a. When 12.1a lands,
return them to 11.1b. Let 10.1 proceed alongside all three. Give overlapping files in
`core/write-imp`, `core/state`, `core/turns`, `imps/imps` and the host driver to one agent at a
time. Rebase at each handoff. These handoffs do not add dependencies between pieces.

Give each migration its [own change](./route.md#stored-state). Test each piece from the preceding
build. Interrupt each migration and compare the result with a direct upgrade from the preceding
release. For steps 11 and 12, prove that the older daemon refuses the new database before writing.
Roll back with the previous image and the pre-upgrade database copy.

### 10. Host memory in the core

Build from [host memory](./core/host-memory.md). One imp can have several live VMs. Identify them
before changing how the core charges them.

In 10.1, move the governor behind `MemoryDeps`. Keep today's admission interface. Use temporary
adapters for host readings, the clock, events, policy and locked template memory. Preserve the
separate [cold boot request](../architecture/guests/memory.md#boot-and-wake-reservations) for an
eligible fixed guest when a wake lacks ordinary RAM.

Keep `readRemovalVms` in the inventory that `impd/create-impd-imps.ts` gives the governor. Count
every VM an open or parked removal may own, including a restore child absent from the imp row. For
each unreadable VM, charge the imp's maximum. After a proven stop or absence, keep the empty
inventory even if the row still says running.

Keep the separate pool lock. Never wait for a victim's turn or put another guest to sleep during
recovery. When a start puts another guest to sleep, return the start operation to the caller.

In 10.2a, choose the VM ID before asking for memory. Carry it through launch and stored work. Reuse
the stored ID on replay and the live ID on a grow. Give a replacement VM its own ID, including a
kernel boot after a failed template restore. Keep the imp ID for turns and priority.

Build and test the [startup inventory](./core/host-memory.md#after-a-restart) without changing
adoption or cleanup order. Update the host driver and its replay suite to measure processes without
group records. Return verified ID changes from adoption. Keep today's grants, reservations and
releases until 10.2b.

In 10.2b, switch grants and releases together. Run `rebuild` before recovering cut work and `follow`
after commit, before other followers. Test
[each change of ownership](./core/host-memory.md#when-a-charge-begins-and-ends), rollback, repeated
exit reports and a survivor through restart. Remove the releases these replace, the public
`RamAdmission` type and the wake's admission callbacks.

Implement `capPoolMib` and update the host replay suite. Test replacement while a grow waits and
after it sends the plug but before the reply arrives. Check that neither the old grow nor its
cleanup can touch the replacement's charge or limits. Repeat with two VMs sharing one imp.

Then reject nested grants. Test cancellation while queued and during a victim's sleep. Let a sleep
already under way finish before the next grant. With a test clock, check that impd refuses the
request and tries no new victim at the limit, and that production passes the limit. The owner
accepted [the risks of a slow disk and of one that hangs](./core/host-memory.md#accepted-risks).

At the end of v9, compare the charges with the VMs on a host that has run for a day. 10.2b doesn't
wait for this. Independently match VM IDs to processes. Recompute RAM and pool charges from host and
guest readings. Check reservation amounts and expiries against timed requests. Use the same
observations for both calculations. Repeat a sample if the VM changed. Include templates and parked
survivors. Match outstanding grants to their starts and grows.

| Piece                           | Outcome                                                                                                                                                                            | Files it owns                                                                                                                                                                                                                                              | Waits for      | Size   | Finished when                                                                                                                                       |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 10.1 The queue for memory       | The core grants memory in one queue that waits for no imp                                                                                                                          | `core/host-memory`, `imp-ops/governor`, `vm/memory`, `core/turns` (try sleep), `platform/process/priority-semaphore.ts`, `vm/imps-contract/ram-admission.ts`, `imps/imps` (admission), `impd/start-impd-tickers.ts`, `surface/create-router.ts`            | 9.3, 5.2, 7.4b | medium | Two competing boots skip held turns and make progress when eligible victims exist. On a full KVM host, a boot puts an idle imp to sleep and starts. |
| 10.2a VM identity and inventory | Name each VM before admission and match the VMs found at startup.                                                                                                                  | `core/host-memory`, `core/life/boot`, `core/drivers` and `drivers` (VM and host), `test-utils/host`, `vm/host`, `vm/imps-contract`, `vm/runtime`, `vm/backends/firecracker`, `vm/templates`, `vm/memory`, `imps/imps` (starts)                             | 10.1           | medium | Test replay, adoption under a new ID, two VMs for one imp and a VM no row names.                                                                    |
| 10.2b Charges by VM             | Switch to VM grants. End charges on committed changes. The piece may change about 100 production files, over the limit of 40, because grants and releases have to switch together. | `core/host-memory`, `core/state`, `core/turns`, `core/life` (boot and removal), `core/drivers/host`, `drivers/host`, `test-utils/host`, `imps/imps`, `vm` (admission, adoption and cleanup), `platform/process/priority-semaphore.ts`, `surface` (signals) | 10.2a          | medium | Reject a nested grant. Pass the replacement and shared cap tests.                                                                                   |
| 10.3 Would it fit               | `system.fits` answers from the core and from each part with a rule, and the sums in the clients go                                                                                 | `core/fits`, `libs/api/src/contract` (fits), `apps/cli/src/hosts/create-placed.ts`                                                                                                                                                                         | 10.2b          | small  | "It gives every reason that an imp doesn't fit"; its answer and a grant of memory agree                                                             |

### 11. Saved files and holds

Build from [files and checkpoints](./core/files-and-checkpoints.md).

In 11.1a, include the imp projection, events and followers, the host fault reader and its driver
contract. Preserve the hold separately from the boot ID on migration and every write. Test a held
imp with an unknown ID alongside a free imp with an unknown ID.

Compare cleanup before and after 11.1b on a copy of a real host's database with the same storage
inventory. Compare file IDs and storage keys across successive passes. Keep IDs, paths and digests.
Existing readers and writers must keep working as each caller moves to `openHolds`.

| Piece                               | Outcome                                                                                                                                                      | Files it owns                                                                                                                                                                                                                                  | Waits for | Size   | Finished when                                                                                                                                       |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 11.1a Disk changes and host faults  | Add `diskChangedAtMs` and the host fault column. Write the [fault hold](./core/the-imp.md#the-status-of-an-imp) and both boot ID columns in one transaction. | `platform/db` (imp columns and migration), `core/write-imp`, `core/state`, `core/events`, `core/drivers/host`, `drivers/host`                                                                                                                  | 9.3       | medium | Start the timestamp at migration. Read null while the imp has a VM. Update it on VM end, restore and growth. Preserve a fault hold with no boot ID. |
| 11.1b Labelled holds                | Put `Files` over the store. Migrate tags to labelled holds and keep writes through the old paths consistent.                                                 | `core/files`, `platform/db` (holds and migration), `vm/storage/artifacts`                                                                                                                                                                      | 11.1a     | medium | Cleanup selects the same files. Test label conflicts, concurrent holds, pins and parent disks.                                                      |
| 11.1b.1 Arrival storage             | Add storage for the [`arriving` row](./core/files-and-checkpoints.md#making-files-from-anywhere-else).                                                       | `platform/db` (artifact schema and migration)                                                                                                                                                                                                  | 11.1b     | small  | Interrupt the migration. Existing files stay readable. No caller writes arrivals yet.                                                               |
| 11.1c Saved files and streams       | Finish `Files` and `openHolds`, including arrivals, sealing, reads and streams.                                                                              | `core/files`, `core/drivers/disk`, `drivers/disk`, `vm/storage` (artifacts, XFS and ZFS)                                                                                                                                                       | 11.1b.1   | medium | Kill creation around the rename. Test ZFS streams and block copies. Reject oversized streams and wrong disk lengths without leaving a stage.        |
| 11.2 Capture                        | A checkpoint is a capture                                                                                                                                    | `core/capture`, `imp-ops/checkpoints`                                                                                                                                                                                                          | 11.1c     | medium | The kill test for a capture; a freeze that ran out makes it fail                                                                                    |
| 11.3 Holds of images                | Images keep their files with holds                                                                                                                           | `imps/images` (rows, eviction)                                                                                                                                                                                                                 | 11.1c     | medium | An image in use is never removed                                                                                                                    |
| 11.4 Holds of backups and templates | Backups and templates keep their files with holds; the backup's own freeze and `create-consistent-disk.ts` go                                                | `imp-ops/backup`, `imps/images/template-service.ts`, `imps/imps` (disk copy and removal), `core/capture` and `impd` (capture and hold wiring), `platform/db` (backup tables and artifact kinds), `vm/storage` (backup trees and artifact tags) | 11.2      | medium | A backup run and a clean-up at the same time both end well                                                                                          |

### 12. Claims

Build from [holding an imp](./core/holding-an-imp.md) and [moves](./features/moves.md).

In 12.1b, guard both the fast path for a running guest and the queued path.
[Recover each claim](./core/start-and-stop.md#start) after matching, before `afterImps`. Defer
claims with open work until it ends.

In 12.3, prepare images to read and recover builder claims. In 12.4, put policy, exposure and grants
behind the write proof. Keep checking move marks and builder kinds until both pieces land. Then 12.2
converts the builders, and each new move takes a claim.

In 12.2, convert builder kinds in [one migration](./core/holding-an-imp.md#build-it). No move is
[open during the upgrade](./route.md#work-that-is-still-open). When the migration finds a move mark,
an open ticket, an open move start or a staged imp, stop the start and name the row. Check counts by
owner. Match each builder to the imp ID, owner, token and recovery state of its claim. Stop using
the old columns. Keep them until step 18.

Give 12.2 all remaining mark readers and writers. Include the receiving commit in `core/state` and
`imp-ops/moves`, and checks in `core/turns`, `core/write-imp`, `imps/imps`,
`services/access/read-access-check.ts`, guest activity and network routing. Hand over the
compatibility checks from 12.1b, 12.3 and 12.4 at conversion.

| Piece                                | Outcome                                                                                                                   | Files it owns                                                                                                                                                                                                | Waits for        | Size   | Finished when                                                                                                                                                     |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 12.1a Claim storage                  | Add nullable claim columns. Leave existing imps unclaimed.                                                                | `platform/db` (claim columns, migration and row reads)                                                                                                                                                       | 9.3, 5.2         | small  | Interrupt the migration. Old marks still govern. The older daemon refuses the upgraded database.                                                                  |
| 12.1b Claims in the core             | Store a claim, hide or refuse its imp and recover the claim at startup.                                                   | `core/claims`, `core/write-imp`, `core/tables`, `core/turns`, `core/state` (followers), `core/events`, `imps/imps` (uses and recovery), `surface` (visibility and call access), `impd/impd-startup-steps.ts` | 12.1a            | medium | Kill at each claim write. A claim without `recover` fails to compile.                                                                                             |
| 12.3 Builders on claims              | Register the owner of builder claims and its recovery                                                                     | `imps/images/builders`                                                                                                                                                                                       | 12.1b, 11.3      | small  | Test recovery on a builder claim. A restart still finds and removes an old builder.                                                                               |
| 12.4 Rights and rules with the proof | Policy, exposure and grants write with the proof, still to their old columns                                              | `network/egress`, `network/broker/broker-service.ts`, `network/https/exposure-service.ts` or its successor, `platform/db` (grants, exposure)                                                                 | 12.1b            | medium | Each write and the start of a move, in both orders                                                                                                                |
| 12.2 Moves on claims                 | Moves take claims from their first step, and the migration converts builders and refuses an open move                     | `imp-ops/moves`, `platform/db` (move and builder migration), `imps/images/builders` (cutover), `network/tailnet-names` (check of the mark)                                                                   | 12.4, 12.3       | medium | Recover a converted builder. The upgrade stops on each planted row of an open move and names it. The kill test of a move on either host ends with one usable imp. |
| 12.5 Parts over today's columns      | Policy, exposure, grants, checkpoints and leases each declare what a copy of an imp carries, and still use today's tables | `network/egress`, `network/broker/broker-service.ts`, `platform/db` (grants, exposure), `imp-ops/checkpoints`, `features/leases`                                                                             | 12.4, 11.2       | medium | Each part goes through each kind of copy; one without a rule for a copy fails to compile                                                                          |
| 12.6 Holds of moves                  | Moves and artifact sets keep their files with holds                                                                       | `imp-ops/moves`, `imp-ops/artifact-sets`                                                                                                                                                                     | 11.2, 12.2       | small  | A cut move leaves no file that nobody holds                                                                                                                       |
| 12.7 Clean-up by holds               | Clean-up removes what nobody holds, and the storage gate goes                                                             | `core/files`, `vm/storage/create-storage-gc.ts`                                                                                                                                                              | 11.3, 11.4, 12.6 | small  | The list of what it would remove is right on a disposable host that `v9.0.0-rc.16` has filled                                                                     |

### 13. One create

Build from [the-imp](./core/the-imp.md), [forks](./features/forks.md),
[backups](./features/backups.md).

In 13.2, check the new imp's name before you touch the source. The core never branches on the word
"fork": a disk fork is a capture and a create like any other.

| Piece                        | Outcome                                                                                                                                                                                                                                                     | Files it owns                                             | Waits for         | Size   | Finished when                                                                                                     |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ----------------- | ------ | ----------------------------------------------------------------------------------------------------------------- |
| 13.1 Create, for the API     | `imp.new` makes each imp that the API asks for                                                                                                                                                                                                              | `core/create`, `imps/imps` (create)                       | 10.2b, 11.2, 12.5 | medium | The kill test for a create; the upgrade refuses an open `imp.create`                                              |
| 13.2 Disk forks              | A disk fork is a capture and a create, and its exemption from the guard goes                                                                                                                                                                                | `imp-ops/checkpoints`, `core/turns`                       | 13.1, 12.5        | medium | A cut fork leaves no half-made imp                                                                                |
| 13.3 Templates and builders  | Both make their imps with the one create                                                                                                                                                                                                                    | `imps/images/template-service.ts`, `imps/images/builders` | 13.1, 11.4, 12.2  | small  | The suites of builds and templates                                                                                |
| 13.4 Restored backups        | A restored imp comes from the one create; a backup of version 1 brings its images too, and its tokens and secrets when it has a copy of the database                                                                                                        | `imp-ops/backup`                                          | 13.1, 11.4, 12.5  | medium | A restore cut at each imp; a backup of each release since 9.0.0 is restored                                       |
| 13.7 Backups of the new form | A run writes the new copy with its parts, the imps that it skipped and why, and the part of images and templates. When the setting asks for them, it adds the parts of secrets and tokens and a copy of the database. All of it is read from today's tables | `imp-ops/backup`, `core/copy-database`                    | 13.4              | medium | A run is restored on an empty host with its templates, secrets and tokens, and the restore names each skipped imp |
| 13.5 Staged moves            | A receiving host makes its imp with the one create                                                                                                                                                                                                          | `imp-ops/moves`                                           | 13.1, 12.6        | medium | The kill points of the receiving host                                                                             |

### 14. Memory forks, and a whole life in the core

Build from [forks](./features/forks.md), [life](./core/life.md) and [drivers](./core/drivers.md).

In 14.4 and 14.5, move each decision from `imps/imps` and each step from `vm/runtime`. Keep the
kinds of stored work, their steps and the order of the steps, since an upgrade
[carries them over](./core/life.md#parked-work). Move the code first and change it after, in
separate pull requests. Give 14.4 and 15.3 to one builder.

Put the matching after a restart in `core/life/match`, beside the other parts of an imp's life. It
calls the VM driver, and `core/state` calls no driver.

| Piece                                       | Outcome                                                                                                                                                                                           | Files it owns                                                                                                                                                  | Waits for              | Size   | Finished when                                                                                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 14.3 The second create goes                 | `imp-commands.ts` creates nothing. What moves and image restores still use of `imp-ops/imp-import` goes to the folder that uses it, and the rest is deleted                                       | `imps/imps/imp-commands.ts`, `imp-ops/imp-import`, `imp-ops/moves`, `imp-ops/backup`                                                                           | 13.3, 13.5, 13.7, 14.1 | small  | A search finds one insert into `imps`; the wake comparison passes                                                                               |
| 14.1 Memory forks                           | A memory fork is a capture with memory and a create, and the last exemption goes. The kind `vm.fork-memory` goes with it.                                                                         | `core/capture`, `core/turns`, `vm/runtime`, `imps/imps` (memory fork)                                                                                          | 13.2                   | medium | The memory fork suite on real Firecracker, with its time beside the old one                                                                     |
| 14.2 Boot templates behind the driver       | `VmDriver.templates` builds and claims them                                                                                                                                                       | `vm/templates`, `core/life` (templates), `docs/design/macos`                                                                                                   | 14.1, 14.5             | medium | The template suite                                                                                                                              |
| 14.4 Starts in the core                     | The core decides a start and runs its steps: the boot, the memory it needs, the disk, the network and the wait for the guest                                                                      | `core/life/start`, `imps/imps` (starts), `vm/runtime` (boots)                                                                                                  | 14.1, 14.3             | medium | The kill test for a start. The boot suites on real Firecracker.                                                                                 |
| 14.5 Wakes, sleeps and matching in the core | The core decides and runs a wake and a sleep, and matches imps to their VMs after a restart                                                                                                       | `core/life/wake`, `core/life/sleep`, `core/life/match`, `core/turns` (try sleep), `imps/imps` (wakes, sleeps, liveness and matching), `vm/runtime`, `vm/sleep` | 14.4, 15.3             | medium | The kill test for a wake, a sleep and a restart. The wake comparison passes before the merge.                                                   |
| 14.6 Only driver code in `vm`               | `vm` implements the [driver interfaces](./core/drivers.md) and decides nothing about an imp. The boot, wake and sleep cases of `create-vm-runtime.test.ts` move beside the core modules they test | `vm`, `drivers`                                                                                                                                                | 14.5, 14.2             | medium | A daemon with an empty feature list creates, starts, wakes, sleeps, stops, restores and removes an imp. Lint finds no import of `imps` in `vm`. |

### 15. Access, grants and the network

Each name links to the page it builds from.

| Piece                                                                 | Outcome                                                                                                                                                                                              | Files it owns                                                                                                  | Waits for  | Size   | Finished when                                                                                  |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ---------- | ------ | ---------------------------------------------------------------------------------------------- |
| 15.1 [Access](./services/access.md)                                   | One service says who calls and what they may do                                                                                                                                                      | `services/access`, `identity/auth`, `platform/principal`, `surface/create-token-routes.ts`                     | 4.5e       | medium | Every row of the page's table of decisions                                                     |
| 15.1a [One write check](./services/access.md)                         | Each write checks the caller's rights again in its own transaction, also after a wake                                                                                                                | `services/access`, `imps/imps` (writes), `features` (the checks of a write)                                    | 15.1       | medium | A right that is taken away while the imp wakes stops the write                                 |
| 15.2 [Secrets and grants](./services/secrets-and-grants.md)           | One service owns secrets and grants, and can take a grant from a claimed imp. The piece changes about 100 production files, over the limit of 40, because every writer of a grant switches together. | `services/secrets-and-grants`, `network/broker/secrets`, `platform/db` (grants)                                | 15.1, 14.3 | medium | A grant can be taken from a claimed imp                                                        |
| 15.2b [Grants with a copy](./services/secrets-and-grants.md)          | Each kind of copy brings or leaves grants by one rule, in the transaction that creates the imp. The broker takes a finished credential from the service.                                             | `services/secrets-and-grants`, `imp-ops/moves` (grants), `network/broker/broker-service.ts` (secrets)          | 15.2       | medium | Each kind of copy brings or leaves grants as the page says                                     |
| 15.3 [Hooks of a start](./core/life.md)                               | `beforeStart`, `afterStart` and `afterSlotFreed` run at one place each, and the core keeps the lease of each slot, with its state `leaving`                                                          | `core/life/hooks`, `core/life/leases`, `imps/imps` (network at a start)                                        | 14.4       | medium | A hook that refuses, throws, hangs or is cancelled                                             |
| 15.4 [Programs](./services/programs.md)                               | Open programs and attach to sessions through one service. 15.8 moves the rows of prepared sessions.                                                                                                  | `services/programs`, `imps/exec`, `imps/imps/imp-runtime.ts` (exec), `imps/imps/open-imp-exec.ts`              | 5.2        | medium | A failed setup blocks only starts that need it. Check the current boot and session generation. |
| 15.5a [Host ID](./services/host-identity.md)                          | Read the persistent ID before opening the database and pass the issuer to the signing key loader                                                                                                     | `services/host-identity`, `impd/load-impd-host.ts`, `identity/trust` (key loader), `scripts` (part discovery)  | 4.5e       | small  | A restart keeps the ID and a database copy gets its own                                        |
| 15.5b [Host identity and trust](./services/host-identity.md)          | Validate the ID, write it atomically and move the key and the [trust list](./features/host-calls.md) to moves                                                                                        | `services/host-identity`, `identity/trust`, `features/moves/trust`                                             | 15.5a      | medium | A bad ID stops startup, writes are atomic and ending trust stops all the peer's open reads     |
| 15.6 [Network policy](./services/network-policy.md)                   | One service decides what a guest may reach, with the rules in a table of its own                                                                                                                     | `services/network-policy`                                                                                      | 15.2, 15.3 | medium | On a copy of a real database, the firewall rules before and after are equal                    |
| 15.9 [Firewall rules behind the driver](./services/network-policy.md) | `EgressEnforcement` holds all that knows nftables                                                                                                                                                    | `drivers/enforcement`, `services/network-policy`                                                               | 15.6       | small  | The egress suites, and the same rules before and after                                         |
| 15.7 [The broker's proxy](./features/credential-broker.md)            | Credentials are added in a sealed folder                                                                                                                                                             | `features/credential-broker`, `network/broker/proxy`, `network/broker/tls`, `network/broker/broker-service.ts` | 15.6       | medium | The broker suites; a narrower rule closes its tunnels                                          |
| 15.8 [The broker in the guest](./features/credential-broker.md)       | The certificate is installed after a start, and before a program that needs it; the rows of prepared sessions move to the programs service                                                           | `features/credential-broker`, `network/broker/guest`, `network/broker/identity`, `services/programs` (rows)    | 15.7, 15.4 | small  | A program of a granted imp waits for the install; the wake comparison passes                   |

### 16. Moves

Build from [moves](./features/moves.md). impd has one form of a move, and nothing reads the older
one, because moves stay off [until every host is upgraded](./route.md#one-release).

| Piece                    | Outcome                                                                                                                                         | Files it owns                                                             | Waits for         | Size   | Finished when                                                                                                      |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ----------------- | ------ | ------------------------------------------------------------------------------------------------------------------ |
| 16.1 Artifact sets       | The sets live in the moves folder, and nothing else reads them                                                                                  | `features/moves/sets`, `imp-ops/artifact-sets`                            | 13.5              | medium | The tests of the sets, unchanged but for imports                                                                   |
| 16.2 Tickets with phases | Each ticket has a phase. The migration gives an ended ticket its last phase, and stops on an open one.                                          | `features/moves/tickets`, `imp-ops/moves` (tickets), `libs/api/src/moves` | 16.1, 15.5b, 15.6 | medium | The upgrade keeps each hand-over on record, and stops on a planted open ticket                                     |
| 16.3 The receiving host  | It answers the [host calls](./features/host-calls.md) and `check`, and takes the new copy                                                       | `features/moves/receive`, `imp-ops/moves` (receive), `surface/moves`      | 16.2              | medium | Each kill point of the receiving host, once and twice                                                              |
| 16.4 The sending host    | It sends the new copy, and `moves.send` still waits. The old header, its reader, `move-start`, `move-receive` and the replay of checkpoints go. | `features/moves/send`, `imp-ops/moves` (send)                             | 16.3              | medium | Each kill point between two real hosts on this build; a grant taken back while its imp moves is gone on both hosts |

### 17. The other folders, and the API

Each name links to the page it builds from.

| Piece                                                                 | Outcome                                                                                                                | Files it owns                                                                                                                  | Waits for                                                                                                                                                                                      | Size   | Finished when                                                                                                                      |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| 17.1 [Image rows and names](./services/images.md)                     | One service owns images, their names and what keeps them                                                               | `services/images`, `imps/images` (rows, eviction)                                                                              | 13.3                                                                                                                                                                                           | medium | The images page's list                                                                                                             |
| 17.2 [Image pulls and disks](./services/images.md)                    | Pulls and disk building sit in the images service                                                                      | `services/images/pull`, `imps/images/pull`, `imps/images/rootfs`                                                               | 17.1                                                                                                                                                                                           | medium | The image suites, for an add with its answer and as a stream                                                                       |
| 17.3 [Image builds](./features/image-builds.md)                       | A build runs in a helper that the images service lends                                                                 | `features/image-builds`, `imps/images/create-image-adds.ts`, `imps/images/{build,builders,dockerfile}`                         | 17.2, 15.4                                                                                                                                                                                     | medium | The build suites, for a build with its answer and as a stream                                                                      |
| 17.4 [Templates](./features/templates.md)                             | An image made from an imp                                                                                              | `features/templates`, `imps/images/template-service.ts`, `surface/create-image-routes.ts`                                      | 17.1                                                                                                                                                                                           | small  | The templates page's list                                                                                                          |
| 17.5 [Checkpoints](./features/checkpoints.md)                         | Limits, pins and names of checkpoints in one folder                                                                    | `features/checkpoints`, `imp-ops/checkpoints`, `surface/create-checkpoint-routes.ts`                                           | 14.3                                                                                                                                                                                           | medium | The checkpoints page's list                                                                                                        |
| 17.6 [Forks](./features/forks.md)                                     | Both kinds of fork in one folder                                                                                       | `features/forks`, `imps/imps` (memory fork)                                                                                    | 17.5, 15.2b                                                                                                                                                                                    | small  | A fork carries what its page says, and names what stayed                                                                           |
| 17.7 [Backups](./features/backups.md)                                 | Runs and restores in one folder; the services give the parts of the host, and those of 13.7 go                         | `features/backups`, `imp-ops/backup`                                                                                           | 14.3, 15.1, 15.2b, 17.1                                                                                                                                                                        | medium | The backups page's list                                                                                                            |
| 17.8a [Wake requests](./services/wake-proxy.md)                       | Serve imp requests through one service using the existing listeners and label lookup.                                  | `services/wake-proxy`, `network/proxy` (requests and service readiness), `impd/start-impd-listeners.ts`                        | 7.2b, 4.5e                                                                                                                                                                                     | medium | Run the proxy tests. Time a request to a running imp before and after.                                                             |
| 17.8b [Wake proxy listeners](./services/wake-proxy.md)                | Map whole labels to imp IDs. Track connections by lease. Report failed ports in host info.                             | `services/wake-proxy`, `network/proxy` (listeners and labels), `impd/build-network-start-parts.ts`, `impd/follow-db-writes.ts` | 17.8a, 15.3                                                                                                                                                                                    | medium | Drain old connections. Keep the port if the imp keeps its slot.                                                                    |
| 17.9 [HTTPS](./features/https.md)                                     | Names and certificates in one folder                                                                                   | `features/https`, `network/https`                                                                                              | 17.8a                                                                                                                                                                                          | medium | The HTTPS suite                                                                                                                    |
| 17.10 [Tailnet names](./features/tailnet-names.md)                    | A Tailscale name for each imp, in one folder                                                                           | `features/tailnet-names`, `network/tailnet-names`                                                                              | 17.8b, 12.2                                                                                                                                                                                    | small  | The tailnet suites                                                                                                                 |
| 17.11 [Public exposure](./features/public-exposure.md)                | The exposure columns become a table of this feature                                                                    | `features/public-exposure`, `platform/db` (exposure)                                                                           | 17.9, 15.2                                                                                                                                                                                     | small  | "It keeps an imp public across the migration"                                                                                      |
| 17.12 [Commands](./features/commands.md)                              | Running a command and copying files, in one folder                                                                     | `features/commands`, `surface/exec`, `imps/files`                                                                              | 15.4, 15.1                                                                                                                                                                                     | medium | The tests of commands                                                                                                              |
| 17.13 [Sessions](./features/sessions.md)                              | Terminals and their logs, in one folder                                                                                | `features/sessions`, `imps/imps/sessions`, `imps/imps/session-logs`                                                            | 15.4, 11.1c                                                                                                                                                                                    | medium | The session suites                                                                                                                 |
| 17.14 [SSH](./features/ssh.md)                                        | SSH in one folder                                                                                                      | `features/ssh`, `imps/ssh`, `surface/ssh`                                                                                      | 15.4, 15.1                                                                                                                                                                                     | medium | The SSH suites                                                                                                                     |
| 17.15 [Guest services](./features/guest-services.md)                  | Programs a guest keeps running, in one folder                                                                          | `features/guest-services`, `imps/imps/services`, `surface/create-service-routes.ts`                                            | 5.2, 11.1c                                                                                                                                                                                     | small  | The services suite                                                                                                                 |
| 17.16 [Tunnels](../../services/daemon/src/features/tunnels/DESIGN.md) | Move the API socket and both directions of port forwarding together.                                                   | `features/tunnels`, `surface/create-tunnel-socket-route.ts`, `surface/create-app.ts`, `api` (sockets), `vm/guest-channels`     | 4.5e                                                                                                                                                                                           | medium | Keep HTTP 401 before upgrade for missing or invalid credentials.                                                                   |
| 17.17 [Idle sleep](./features/idle-sleep.md)                          | A loop that tries to sleep, and is refused by any part that objects                                                    | `features/idle-sleep`, `imp-ops/idle`                                                                                          | 10.2b                                                                                                                                                                                          | small  | A lease, a use and a busy guest each keep an imp awake                                                                             |
| 17.18 [The watchdog](./features/watchdog.md)                          | A silent guest is found, and its fault can be read                                                                     | `features/watchdog`, `imp-ops/watchdog`, `imps/imps/kernel-oops-watch.ts`                                                      | 11.2, 5.2                                                                                                                                                                                      | small  | The suite `chaos`                                                                                                                  |
| 17.19 [Sign-in](./features/sign-in.md)                                | Browser sessions, passkeys and OAuth clients, in one folder                                                            | `features/sign-in`, `surface/oauth`, `surface/auth`                                                                            | 15.1, 11.1c                                                                                                                                                                                    | medium | An ended session stays ended after a restart                                                                                       |
| 17.20 [Telemetry](./features/telemetry.md)                            | Metrics and traces, in one folder                                                                                      | `features/telemetry`, `platform/telemetry`                                                                                     | 10.2b, 11.1c                                                                                                                                                                                   | small  | Each metric of today is still there under its name                                                                                 |
| 17.21 [Host upkeep](./features/host-upkeep.md)                        | Host facts, clean-up and upgrades, in one folder. An upgrade refuses while a move, or work of a dropped kind, is open. | `features/host-upkeep`, `surface/create-system-routes.ts`, `deploy`                                                            | 12.7, 15.1, 10.3, 13.7                                                                                                                                                                         | medium | An agent finds and clears a planted fault through the API. `upgrade.sh` refuses a planted open move, names it and changes nothing. |
| 17.22 [Events and operations](./features/events-and-operations.md)    | What clients follow, in one folder                                                                                     | `features/events-and-operations`, `platform/events`, `surface/create-event-routes.ts`, `surface/create-operation-routes.ts`    | 15.1, 7.2b, 14.5, 15.1a                                                                                                                                                                        | medium | A client that reconnects misses nothing                                                                                            |
| 17.23 [The dashboard's pages](./features/dashboard.md)                | The dashboard is served by a part with routes                                                                          | `features/dashboard`, `surface/dashboard`                                                                                      | 17.19                                                                                                                                                                                          | small  | The dashboard suite                                                                                                                |
| 17.24 [MCP](./features/mcp.md)                                        | The MCP server is a part with routes                                                                                   | `features/mcp`, `surface/mcp`                                                                                                  | 17.19                                                                                                                                                                                          | small  | The MCP suites                                                                                                                     |
| 17.25 [The imps API](./features/imps-api.md)                          | Create, list, change, remove and explain, with `allowedActions` and the fields of each feature                         | `features/imps-api`, `surface/create-imp-routes.ts`, `imps/imps/imp-presenter.ts`                                              | 15.6, 17.6, 17.11, 17.13, 17.15, 17.18, 10.3, 17.1, 17.10, 17.17, 17.20                                                                                                                        | medium | An imp's view is the same before and after                                                                                         |
| 17.26 [Answers for start, sleep and stop](./core/public-api.md)       | These calls answer with an operation, in every client                                                                  | `libs/api/src/contract`, `adapters/client`, `apps/cli` (life), `apps/dashboard` (life), `libs/mcp` (life)                      | 17.25, 17.22                                                                                                                                                                                   | medium | The upgrade script of this build on a host with `v9.0.0-rc.16`                                                                     |
| 17.30 [Answers for changes and removals](./core/public-api.md)        | Return an operation ID for removals and updates that start work, or `null` for labels alone.                           | `libs/api/src/imps`, `apps/cli` (changes), `apps/dashboard` (changes), `apps/pulumi`, `libs/mcp` (changes)                     | 17.26                                                                                                                                                                                          | medium | An update of labels alone has no operation to wait for; the Pulumi suite                                                           |
| 17.27 [Answers for copies](./core/public-api.md)                      | Checkpoints, restores, forks and templates answer with an operation                                                    | `libs/api` (checkpoints, forks, templates), `apps/cli` (copies), `libs/mcp` (copies)                                           | 17.26, 17.4                                                                                                                                                                                    | medium | Each call, with a short wait and with none                                                                                         |
| 17.28 [Answers for the host](./core/public-api.md)                    | Backups and clean-up answer with an operation. impd stores a clean-up, so its result outlives a restart                | `libs/api` (backups, system), `apps/cli` (host)                                                                                | 17.26, 17.7, 17.21                                                                                                                                                                             | medium | The same, for these calls, and the two open lines about clean-up on the host upkeep page                                           |
| 17.31 [A send answers with its ticket](./features/moves.md)           | `moves.send` answers at once, and the CLI follows the ticket to its end                                                | `libs/api/src/moves`, `apps/cli/src/commands/move-command.ts`                                                                  | 17.26, 16.4                                                                                                                                                                                    | small  | A move that is followed to its end, and one whose CLI is killed                                                                    |
| 17.29 [The old wiring goes](./core/features-and-wiring.md)            | `createParts` is the only wiring, and the old folders are empty                                                        | `impd`, `imps`, `imp-ops`, `network`, `identity`, `surface`                                                                    | 15.8, 17.10, 17.12, 17.14, 17.16, 17.17, 17.20, 17.23, 17.24, 17.27, 17.28, 15.9, 17.30, 17.31, 14.2, 17.3, 14.6, 15.1a, 17.32a, 17.32b, 17.32c, 17.32d, 17.32e, 17.32f, 17.32g, 17.32h, 17.33 | medium | The list of old paths names only what step 18 deletes                                                                              |

#### Features off the old code

The folders of these features moved early, and still call the old code. In each piece here, end that
for one feature:

- Use `Imp` and `Ask`, and return each refusal. Delete `ImpRecord`, `ImpTarget` and the errors that
  impd throws for a refusal with their last user.
- Meet each line of the feature's page that needs no piece of stage 4.
- Delete the feature's list of exceptions to the import rule in `.oxlintrc.json`.

| Piece                                                                    | Outcome                                                                                                                                                                                                                                                     | Files it owns                           | Waits for          | Size   | Finished when                                               |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- | ------------------ | ------ | ----------------------------------------------------------- |
| 17.32a [Commands](./features/commands.md)                                | Commands use only the core and services                                                                                                                                                                                                                     | `features/commands`                     | 17.12, 14.5, 15.1a | medium | The commands page's list; no exception is left              |
| 17.32b [Guest services](./features/guest-services.md)                    | The same, for guest services                                                                                                                                                                                                                                | `features/guest-services`               | 17.15, 14.5, 15.1a | small  | The guest services page's list; no exception is left        |
| 17.32c [HTTPS](./features/https.md)                                      | The same, for HTTPS                                                                                                                                                                                                                                         | `features/https`                        | 17.9, 14.5, 15.1a  | small  | The HTTPS page's list; no exception is left                 |
| 17.32d [Leases](./features/leases.md)                                    | The same, for leases                                                                                                                                                                                                                                        | `features/leases`                       | 4.5e, 14.5, 15.1a  | small  | The leases page's list; no exception is left                |
| 17.32e [Moves](./features/moves.md)                                      | The trust list and the signing key use only the core and services. 16.1 to 16.4 build the rest.                                                                                                                                                             | `features/moves`                        | 15.5b, 14.5, 15.1a | small  | No exception is left                                        |
| 17.32f [Sessions](./features/sessions.md)                                | The same as commands, for sessions                                                                                                                                                                                                                          | `features/sessions`                     | 17.13, 14.5, 15.1a | medium | The sessions page's list; no exception is left              |
| 17.32g [SSH](./features/ssh.md)                                          | The same, for SSH                                                                                                                                                                                                                                           | `features/ssh`                          | 17.14, 14.5, 15.1a | medium | The SSH page's list; no exception is left                   |
| 17.32h [Tunnels](../../services/daemon/src/features/tunnels/DESIGN.md)   | The same, for tunnels                                                                                                                                                                                                                                       | `features/tunnels`                      | 17.16, 14.5, 15.1a | small  | The list in the feature's `DESIGN.md`; no exception is left |
| 17.33 [Clear `platform`](./core/features-and-wiring.md#the-bottom-layer) | `platform` holds the database, the logs and the config, and imports no layer above it. Each rule about access, network policy, grants, checkpoints and moves goes to the part that owns it, and a rule whose owner arrives in stage 4 goes with that piece. | `platform`, `.oxlintrc.json` (its zone) | 14.5               | medium | A planted rule about an imp in `platform` fails a check     |

### 18. Clear out

Build from [route](./route.md).

| Piece                     | Outcome                                                                                                          | Files it owns                                                              | Waits for | Size   | Finished when                                                                  |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | --------- | ------ | ------------------------------------------------------------------------------ |
| 18.2 Delete the old forms | The unread columns, the old stage names and the list of old paths go, and the upgrade converts what a host holds | `libs/api`, `platform/db/migrations`, `.oxlintrc.json` (list of old paths) | 17.29     | medium | The list of old paths is gone, and the upgrade test from `v9.0.0-rc.16` passes |

## What runs side by side

The dependencies alone allow at most 27 pieces at once. Before assigning a piece, check every entry
in its **Waits for** column, the holds below and which files other agents own. Two pieces can share
a starting point and still need different work to finish first.

- After 0.1, start 1.1, 1.3, 1.6, 1.7, 1.8 and 2.1 independently.
- After 3.1, work on turns alongside the list of parts.
- After 7.2b, start disk and network together. Both 8.2a and 8.2b need 8.1 and 7.3b.
- After 9.3, start memory, files and claims in parallel where their files allow it. Files and claims
  meet at 12.3 and 12.5. Memory joins them at 13.1.
- After 13.1, start disk forks. Restored backups also need 11.4. Templates and builders need 11.4
  and 12.2. Staged moves need 12.6.

Give a free agent the next piece on one of **the longest chains of dependencies** first. Each spans
46 pieces. For example, start with 0.1, 2.1, 2.2, 2.3, 3.1, 4.1, 4.3, 4.4a, 4.4b, 4.4c, 4.6, 4.5a,
4.5b, 4.5c, 4.5c.2, 4.5c.3, 4.5d and 4.5e.

Continue with 7.2b, 7.3a, 8.1, 8.2a, 8.2c, 9.1a, 9.1b, 9.2, 9.3, 11.1a, 11.1b, 11.1b.1, 11.1c, 11.3,
12.3, 12.2, 12.6, 13.5, 14.3, 14.4, 15.3, 17.8b, 17.10, 17.25, 17.26, 17.27, 17.29 and 18.2.

### Folders that move early

Access (15.1), the host ID (15.5a), programs (15.4), wake requests (17.8a), HTTPS (17.9), commands
(17.12), SSH (17.14) and tunnels (17.16) belong to steps 15 and 17, and have no technical
dependencies on steps 8 to 14. The move of events and operations into their folder has none either:
it may merge as a change of its own, before the rest of 17.22. Each may merge early if both
conditions hold.

- The piece has no migration. A piece that turns out to need a migration waits for 11.1c.
- Each answer of the API stays as it is. A change that a page marks as noticed by callers ships with
  the folder's own step, in a later change.

For 15.4, 17.8a and 17.16, register each part and switch its callers in the same change. Check file
ownership separately. If the agent on 8.2c, 9.1a or 9.1b owns a file, wait for that agent to hand it
over.

- In 15.4, hold the turn for required setup. Refuse a start if the boot changes after setup.
  Validate the session generation and record a newly prepared generation in `prepared_sessions`
  before releasing the turn. Stream outside the turn. If an attach requires setup, refuse it without
  a matching record. On attach, wake the imp unless `wake: false`. Never start a replacement session
  on attach or retry a start whose outcome is unknown. Release the use once on failure or when the
  stream ends. Move commands in 17.12, sessions in 17.13 and SSH in 17.14.
- In 17.8a, recheck the target after a wake. Release the use once on failure, disconnect, stream
  completion or WebSocket close. Keep public errors unchanged. Adapt the existing listeners and
  label lookup to supply `listen` and `findLabel` for HTTPS.
- In 17.8b, take over the wake proxy's `afterSlotFreed` from `impd/build-network-start-parts.ts`,
  and close the old lease's connections in that hook before the slot is reused. Switch HTTPS to the
  service, remove the adapters and change refusal responses. Include
  `features/host-upkeep/build-host-answers.ts` and `libs/api/src/schemas/system-info-schema.ts` for
  failed ports.
- In 17.16, extend `SocketRoute` in `api/types.ts` and authenticate before upgrade in
  `api/create-part-routes.ts`. Replace the legacy `/tunnel` reservation in
  `api/create-route-registry.ts` and the old mount together. Move `tunnel-session.ts` and
  `reverse-forwards.ts` from `vm/guest-channels`. Keep shared channel helpers there. Run the tunnel
  tests. An idle listener allows sleep and ends when the imp sleeps. Accept only for its owner and
  recheck the original VM after waiting for the turn.

## Where work stops

For the 4.2 trial, follow [when to stop](./route.md#when-to-stop).

At each of these points, hold the pieces named until the measure is good. Go on with the other
pieces.

For 9.3, keep one disposable KVM host and its data through a restore, a stop, a watchdog restart and
a removal. In each case, read the operation ID from the journal and kill impd while the work is
open. Check that a new impd finishes that operation without another request. Compare each imp's row
with its VM, disk, leases and memory charge. Check that the removed imp has no row, live resources
or holds left. Keep files held by others. Leave unheld artifacts for
[retention](./core/files-and-checkpoints.md#what-removes-files).

| After                  | Measure                                                                                                                  | Until then, hold                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------ | -------------------------------- |
| step 1                 | each test fails on its planted fault, and the noise of the wake comparison is known                                      | 3.1                              |
| 3.3b                   | a trial host logs no nested wait, and wakes are within 10%                                                               | 3.4                              |
| 4.2 and 4.5e           | the proof needs no exceptions, the leases edits stay local, the packed client works alone and impd starts without leases | 5.2, 8.2a, 8.2b, all early moves |
| 7.2b                   | wakes are within 10%, and one file writes the state                                                                      | 8.2a and 8.2b                    |
| 9.3                    | one host has run the stored restore, stop, restart and removal through restarts, and each imp matches its record         | 10.1, 11.1a, 12.1a               |
| 12.7                   | the list of files to remove is right on a disposable host that `v9.0.0-rc.16` has filled                                 | the release                      |
| 12.2                   | the migration preserves each claim, and stops on a planted open move with its row named                                  | 13.5                             |
| 14.3                   | wakes and creates are within 10%                                                                                         | 14.4 and 15.2                    |
| 14.5, before its merge | wakes are within 10%                                                                                                     | its merge, and stage 3           |
| 15.8                   | the firewall's rules are equal before and after, and wakes are within 10%                                                | the release                      |

Take a measure that fails twice to the owner, as [when to stop](./route.md#when-to-stop) says.

## Fixes that arrive meanwhile

- **Fix the code that runs.** A fix for something broken lands on `main` first, in the old code if
  that is what runs, with a test through the public API. It never waits for a piece.
- **The piece follows the fix.** The agent that owns the file rebases, and the fix's test passes on
  the new code before the piece merges.
- **When the file has moved,** fix it in its new folder, and never bring the old path back.
- **When the fix is a piece,** such as a restore that a crash cuts short, move the piece forward if
  what it waits for is merged. If not, fix the old code when somebody would lose data.
- **Security fixes go first,** and may stop any piece.
- **Anything else waits.** File a new feature or a nicer behaviour, and build it on the new
  structure.

## The freeze

- It starts when 0.1 is finished. Until then, features go on as usual.
- During the freeze, merge only the pieces, fixes, security fixes and dependency updates. When an
  update changes how impd behaves, merge it between two steps.
- It ends when the [one release](./route.md#one-release) has shipped.

## Designer's calls and assumptions

- The core's whole life comes before the features. A feature that moves onto half a core would move
  again.
- A fast wake needs the comparison before 14.5 merges, since that piece moves every step of a wake.
- Programs come before the broker, although their folder is one of the last. The broker prepares a
  guest through them.
- Sessions, guest services, sign-in and telemetry wait for 11.1c, since each may add a table.
- macOS support has no piece. It is a feature that impd lacks, so it waits for the end of the
  freeze. 14.2 only brings its pages into line with the drivers.
- The designer assumed that the early folders need no migration. Each agent checks its page's tables
  before it starts.
- The designer estimated the sizes from today's line counts and imports. The first agent on a piece
  checks its size, and splits it before building.

## Done when

- [ ] Every piece is merged, with its test.
- [ ] Every hold was measured, and its numbers are in the tracking issue.
- [ ] The list of old paths is empty and deleted. `imps`, `imp-ops`, `network`, `identity` and
      `surface` are gone, `vm` holds only driver code, and `platform` no rule about imps.
- [ ] Each "Done when" line of these pages and of each `DESIGN.md` is ticked and names its test. Of
      the controller and plugin pages, only the sketches that type-check count, because building
      either is [out of scope](./target.md#out-of-scope).
- [ ] Three agents that know only the repo each change a different feature, and touch only its
      folder, `create-parts.ts` and generated files.
- [ ] Killing impd at each point of a restore never loses an imp, and the median wake is at most 10%
      slower than before step 1.
- [ ] A rehearsed upgrade from `v9.0.0-rc.16` keeps a running, a sleeping and a stopped imp, with
      their checkpoints.
- [ ] `docs/design/contract/` is gone, since each of its types is in the code.
