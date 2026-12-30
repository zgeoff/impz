# How today's impd becomes this design

Change impd in place. Test each of the 18 steps as an upgrade on disposable hosts. Ship them to the
hosts as [one release](#one-release). Find which pieces can run side by side in
[the plan](./plan.md).

```mermaid
flowchart LR
  tests["1 to 2: tests, work that waits"] --> frame["3 to 7: turns, parts, one writer"]
  frame --> life["8 to 10: stored work, memory"]
  life --> files["11 to 14: files, claims, one create"]
  files --> parts["15 to 17: network, moves, folders"]
  parts --> clear["18: clear out"]
```

[Freeze new features](./plan.md#the-freeze) after the last fixes ship. Keep fixing bugs in the code
that runs on the hosts.

## Rules for every step

### New code beside old code

- Old code may call new code. New code never imports old code. When the core needs an old file, move
  the file into the core or behind a driver in the same change.
- Find each old file or folder and its deletion step under `settings.impd.oldPaths` in
  [the lint config](../../.oxlintrc.json). A new use fails lint. You can remove old imports and
  rows. You can't add either, add files to old folders or postpone a deletion.
- When you delete the last file in a row, move its path from `oldPaths` to `retiredPaths` so nobody
  can bring it back. When you finish a step, set `completedStep` to its number. CI fails if any old
  path is still listed at its deletion step or later.
- Move code first and change what it does after, in separate commits. A move changes no test but its
  imports.
- Until step 17, a call of the API waits for its work and answers as it does now, also when the work
  behind it is stored. A new call, such as `system.fits`, comes with its step.
- impd and its clients are released together, so a change of the API needs no older form beside it.
  The rules below protect stored imps, disks and backups.

### Work that is still open

An upgrade never carries over a move, or stored work of a kind that this design drops. Both checks
below refuse the upgrade while they find any, and neither can be told to go on:

- `upgrade.sh` looks before it puts an imp to sleep. The host goes on as it was.
- impd looks at its start, before it migrates anything. The database is unchanged, so the old
  release starts on it again.

The refusal names each imp, its open work and how to settle it on the release that is running:

| Still open                                                         | How to settle it                                                                                                            |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| a move, on either host                                             | let it finish, or abort it at the source; after the hand-over it can only finish, so bring the other host back if it's gone |
| `move-start`, `move-receive`, `artifact-publish`, `artifact-fetch` | settle the move that they belong to                                                                                         |
| `imp.create`, `vm.fork-memory`, `artifact-create`                  | let it finish; when it is parked, remove its imp                                                                            |
| a disk stage with the name that restores had before `imp.restore`  | restart the old release, which finishes or clears it                                                                        |

- In the change that drops a kind, add it to the one list that both checks read. Delete the kind's
  steps too, so v9 has no code that finishes such work.
- Every other kind of open work [goes on after the upgrade](./core/life.md#parked-work).
- An impd refuses a database that a newer one has migrated, before it changes anything.
- Never delete the readers of older backups, because a backup may be the last copy. Its copy of the
  database is optional, and no restore of an imp needs it.

### Stored state

- When the SQLite worker exits unexpectedly, impd logs the loss and exits. The supervisor restarts
  impd. A commit may have reached disk before the worker lost its reply. Recover from the rows on
  disk before retrying work or undoing it.
- Run each migration in one transaction, so that a cut one leaves nothing behind.
- Keep each migration in its own change. Test an interrupted upgrade at every migration boundary.
  Compare the final state after all of them at once with the state after one at a time.
- A migration that meets a row it can't map stops the start and names the row. It never guesses, and
  never makes up an owner.

### An upgrade, and the way back

An upgrade puts running imps to sleep, copies the database and replaces the container. So a VM never
runs on under another release.

| Before the upgrade the imp is  | After it                                                                                                                                         |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| running                        | asleep with its memory, and wakes at the next request                                                                                            |
| running, when its sleep failed | the script stops before it replaces anything; imps that it put to sleep stay so                                                                  |
| running, when the host was cut | stopped, with the cause, and boots cold                                                                                                          |
| sleeping                       | asleep; it boots cold only when Firecracker, the kernel or the CPU rule says so                                                                  |
| stopped                        | stopped                                                                                                                                          |
| in the middle of stored work   | the new release finishes the work, or [parks it](./core/life.md#parked-work); the upgrade [refuses](#work-that-is-still-open) for a dropped kind |
| in the middle of a move        | the upgrade [refuses](#work-that-is-still-open), and nothing has changed                                                                         |

Checkpoints, images and session logs stay where they are. Go back by the image or by the copy:

- To go back by the **image**, put the old image back. The database is unchanged. Open work of a
  kind that the old release doesn't know is parked there, from step 2 on, and goes on when the new
  release returns. Only a build whose database has no new migration goes back like this. The release
  that ships has many, so a host never goes back from it by the image alone.
- Go back by the **copy** when the database has moved on, because an older impd refuses it. Put the
  old image and the
  [copy of the database](./features/host-upkeep.md#moving-a-host-to-another-release) back. Every row
  written since is lost. An imp made since is a disk that no row names, and
  [clean-up](./core/files-and-checkpoints.md#what-removes-files) keeps it. What was removed since
  stays removed: the copy may list a checkpoint whose files are gone, or an imp with no disk.

A move that handed over an imp has no way back, because restoring the database cannot undo it. Keep
moves off until you decide to keep the release. Follow the
[handover checks](./features/host-upkeep.md#moving-a-host-to-another-release) for every saved imp,
including one whose move began after the copy. Never start a second copy of an imp whose ownership
is uncertain.

After a copy is put back, the start compares the size of each disk with its row and writes the real
one. A sleeping imp in the copy may have woken since. The file beside its memory says so, and
[it boots cold](./core/life.md#the-kinds-of-work).

### One release

The hosts get all 18 steps in one release, and upgrade to it from `v9.0.0-rc.16`, the last release
before the change of the core. Builds in between run on disposable hosts only. impd keeps no code
for a host that runs such a build, and none for the old form of a move.

[The target page](./target.md#claims-and-their-tests) still asks that each step ships on its own.
The owner has since chosen one release, and only the owner changes that page. Each step keeps the
test that the page names: an upgrade that keeps a running, a sleeping and a stopped imp.

1. Rehearse the whole upgrade and the way back on disposable hosts that the last release has filled,
   one with XFS and one with ZFS. Hold the release if the rehearsal fails.
2. Make three imps on each rehearsal host before its upgrade: `keep-running`, `keep-sleeping` and
   `keep-stopped`. Give each a checkpoint and a file whose digest you write down. Compare state,
   files and checkpoints afterwards.
3. Check the list of files that clean-up would remove, and the firewall's rules before and after,
   against a copy of each real host's database.
4. Set `IMP_MOVE_SETS` to off on every host, check that each host refuses to send an imp and to take
   one, and settle each open move.
5. Copy each host's database, and keep the copy off the host.
6. Upgrade the hosts one right after the other. No imp moves while they run different releases.
7. Use each host: sleep and wake imps, fork one, restore a checkpoint, build an image and end a
   backup run. Decide whether to keep the release.
8. Switch moves on again on every host.

### The tests that each step passes

- The upgrade test of step 1, from the last release, with stored work open that goes on after it.
- A run of the way back that the step promises.
- For steps 3, 7, 10, 14 and 15, the wake comparison on real Firecracker, with the two builds waking
  in turn. Compare with the build before, and with the last release before step 1, so small losses
  can't add up unseen.
- The step's own proof, below, and the "Done when" lines of its page that it makes true. Tick a line
  that needs a move or a backup at the step that builds that.

## The steps

Under "Needs" are the steps that come first, without those that another needed step already needs. A
piece of work may start earlier, as the plan says.

| Step                                                   | Needs  | Stored state                        | Way back |
| ------------------------------------------------------ | ------ | ----------------------------------- | -------- |
| 1. Tests that judge the rest                           | none   | none                                | image    |
| 2. Stored work that can wait                           | 1      | the final step of each operation    | copy     |
| 3. Turns and uses                                      | 2      | none                                | image    |
| 4. The list of parts, with leases                      | 3      | none                                | image    |
| 5. Reads that change nothing                           | 4      | none                                | image    |
| 6. One definition of an imp                            | 4      | none                                | image    |
| 7. One writer of an imp's state                        | 5, 6   | none                                | image    |
| 8. Checkpoint restore as stored work                   | 7      | a new kind of work                  | image    |
| 9. Stops, restarts, growth and removals as stored work | 8      | new kinds of work                   | image    |
| 10. Host memory in the core                            | 9      | none                                | image    |
| 11. Saved files and holds                              | 9      | tags become holds                   | copy     |
| 12. Claims                                             | 11     | image builders become claims        | copy     |
| 13. One create                                         | 10, 12 | a new kind of work, a new backup    | image    |
| 14. Memory forks, and starts and sleeps in the core    | 13     | a new kind of capture               | image    |
| 15. Access, grants and the network                     | 14     | columns become tables               | copy     |
| 16. Moves                                              | 15     | tickets gain a phase                | copy     |
| 17. The other folders, and the API                     | 16     | columns become tables, one per part | copy     |
| 18. Clear out                                          | 17     | old columns and tables go           | copy     |

### 1. Tests that judge the rest

- **Builds:** the fake guest, held to one contract with the real agent. A test that starts the last
  release on a data folder, leaves imps, checkpoints and open work there, and starts this build on
  it. The same test puts the old image and the copy back. A wake comparison of two builds.
- **Deletes:** the stand-ins for the agent that tests write by hand.
- **You notice:** nothing.
- **Proof:** each test fails on a planted fault: a dropped checkpoint row, a renamed step, a slower
  wake.

### 2. Stored work that can wait

- **Builds:** the [seven rules](./core/life.md#what-stored-work-gains) in `libs/durable`, used by no
  kind yet. impd parks work that it doesn't know, and today's lock refuses all but a removal on its
  imp. The start reads the open work before storage clears anything, and both disk drivers leave a
  stage alone when its name holds the ID of such work.
- When queuing work, store the name of its final step. Leave the column null for existing work. If
  the final step changes, park the work and refuse cancellation.
- **Deletes:** the end of unknown work as failed.
- **You notice:** `parked` in the health answer and on an operation.
- **Proof:** "it parks work of a kind it does not know, and starts everything else", with a stage of
  that work on XFS and on ZFS that is there after the start.
- **Way back:** an impd from before this step clears the stages of work that it doesn't know, and
  going back to it would cost the disk. `v9.0.0-rc.16` has this step.

### 3. Turns and uses

- **Builds:** [`withImp`, `tryWithImp` and `openGuest`](./core/holding-an-imp.md) over today's lock
  and counts, with today's check of the caller behind `Check`. The guard against a second imp logs
  in one trial build and throws in the next. The disk fork and the memory fork are its only
  exemptions.
- **Deletes:** `imp-lock.ts`, `lock-free-sleep.ts`, and the copies of the "running and free" test.
- **You notice:** nothing.
- **Proof:** the logging build passes a trial, and logs no nested wait outside the exemptions.

### 4. The list of parts, with leases

- **Builds:**
  [`transact`, `openTables`, the list, its checks and the import zones](./core/features-and-wiring.md).
  `writeImp` honours the existing move mark. Put leases in one folder and replace the checks in
  stop, sleep and move with the same `beforeStop` hook. Give parts their places in
  [startup and shutdown](./core/start-and-stop.md#start).
- **While the two forms coexist,** generate declarations for migrated parts. Read the remaining
  calls, errors and fields from the existing contract, and the handlers from the existing router.
  Count existing tables and procedures under their old owners. Reject duplicate ownership across
  both sets. Move a declaration and its handler together, removing their old entries in the same
  change. Delete the last adapter at 17.29.
- **Trial:** network policy, public exposure and the two commits of a move, written with the proof
  on the fake guest and then thrown away.
- **Deletes:** the old lease service, its routes and the direct checks in stop, sleep and move. Keep
  the network slot drains. Test forced stop recovery in step 9 and copy rules when their paths move.
- **You notice:** the imp view includes `canExec` for the caller.
- **Proof:** the three features of the trial compile against the types with no cast. Three agents
  each make a different change to leases and touch only its folder and generated files.
  [Build without leases](./core/features-and-wiring.md#done-when) and install the packed client
  outside the workspace. Test that client against the calls available at this step.

### 5. Reads that change nothing

- **Builds:** [`repairImp`](./core/holding-an-imp.md) and the
  [guest activity service](./services/guest-activity.md).
- **Deletes:** the repair inside `findImp` and `listImps`, and the side effects of the idle check. A
  read of one imp through the API calls `repairImp` first. A list and a snapshot of events never do.
- **You notice:** when a VM dies, a list shows it up to one pass of the repair later.
- **Proof:** a list of 100 imps writes no row.

### 6. One definition of an imp

- **Builds:** [the definition, its rules for each copy](./core/the-imp.md), `exportImp` and
  `parseCopy`. `parseCopy` reads the backup manifest and the new copy. The names and forms of the
  parts are fixed here, over today's tables.
- **Deletes:** the five lists of fields that are written by hand.
- **You notice:** a fork keeps its main port and says what it left behind.
- **Proof:** an imp whose every field differs from its default goes through each copy. A stored
  manifest of each release since 9.0.0 is read.

### 7. One writer of an imp's state

- **Builds:** [`decideImpChange`](./core/the-imp.md#the-status-of-an-imp). The VM layer and the
  checkpoint code hand it facts, in the commit in which they write a state now. Then the core
  declares the [four driver interfaces](./core/drivers.md), and wraps the code that exists. The
  fault of a host's kernel goes to the two columns that hold it today, now in the commit that ends
  the VM.
- **Deletes:** the writes of a state in the VM layer and in `imp-ops`, and `require-transition.ts`.
- **You notice:** nothing.
- **Proof:** a search finds one file that updates the state. A late fact about an old VM changes
  nothing. One suite runs against each driver and its stand-in.

### 8. Checkpoint restore as stored work

- **Builds:** [`imp.restore`](./core/life.md#a-restore-killed-anywhere). Stages carry the name of
  their work, and a swap proves that the disk in place is the one that was staged. The rule for a
  stage with the old name goes in step 18.
- **Deletes:** `restoreImpDisk`, its halt callback and the restore branch of
  `checkpoint-service.ts`.
- **You notice:** a restore that was cut goes on. One whose swap failed leaves the imp running on
  its old disk. The operation can be followed.
- **Proof:** the kill test at each stored write and driver call, on real XFS and on real ZFS, with a
  cancel at each point and a boot that fails.
- **Way back:** to step 2 or later.

### 9. Stops, restarts, growth and removals as stored work

- **Builds:** `imp.stop`, `imp.restart`, `imp.grow` and `imp.remove`. A forced stop ends leases in
  its own commit. The start compares each disk with its row.
- **Deletes:** the halt, restart, resize and destroy paths of the imp service.
- **You notice:** a removal or a cold restart that was cut goes on by itself.
- **Proof:** the kill test for each kind.

### 10. Host memory in the core

- **Builds:** [the governor behind `MemoryDeps`](./core/host-memory.md), charged by VM from the one
  writer of step 7. `system.fits` answers from the same sums.
- **Deletes:** the releases of a reservation in the imp service, `RamAdmission` as a public type,
  the wake's callbacks into the imp service, and the sums in the clients.
- **You notice:** a start that finds no room in 60 seconds says so, and you can ask again.
- **Proof:** a test in which two boots make room by sleeping each other's imps. At the end of v9,
  after a day on a host, the charges equal the VMs that run.

### 11. Saved files and holds

- **Builds:** [`Files`](./core/files-and-checkpoints.md) over the artifact store, `held.capture` and
  `openHolds`. Images, checkpoints, templates and backups take holds one at a time.
- **Migrates:** each tag to a hold with a label. IDs, paths and digests stay, so no file moves. The
  row of an imp gains the time its disk last changed, which starts as the time of the migration, and
  the core's own column for a fault of the host's kernel.
- **Keeps:** the storage gate, until moves take holds in step 12.
- **Deletes:** `create-consistent-disk.ts` and the backup's own freeze.
- **You notice:** nothing.
- **Proof:** the files that clean-up would remove are the same before and after the migration, on a
  copy of a real host's database.

### 12. Claims

- **Builds:** [claims](./core/holding-an-imp.md), hidden imps, and `recover` in the start. Policy,
  exposure and grants write with the proof, still to their old columns, and do so before moves use
  claims: until then, those writes look at the old mark. These three, checkpoints and leases each
  declare their part of a copy, which step 13 needs. Once moves have claims, they take holds, and
  clean-up goes by holds alone.
- **Migrates:** the builder kind to a claim of images. No move is
  [open during an upgrade](#work-that-is-still-open), so the migration converts none. When it finds
  a move mark, an open ticket or a staged imp, it stops the start and names the row. The marks stay
  in their old columns until step 18. The start after the migration compares the claims with them,
  and nothing else reads them.
- **Keeps:** the steps of `move-start` and `move-receive` until step 16, over a claim where they had
  a mark.
- **Deletes:** `move-transitions.ts`, `isMove`, `destroyStagedImp`, `is-staged-for.ts`, each check
  of the mark or the kind outside its owner, and the storage gate.
- **You notice:** clean-up no longer waits for a backup.
- **Proof:** the upgrade stops on each planted row of an open move, names it and leaves the database
  as it was. The kill test of a move, on either host, ends with one usable imp. The list of files
  that clean-up would remove is right on a disposable host that the last release has filled.

### 13. One create

- **Builds:** [`imp.new` and `createImp`](./core/the-imp.md). The API comes first, then disk forks
  as capture and create, templates, builders, restored backups and staged moves, one at a time.
  Backups write the new copy.
- **Keeps:** the second create in `imp-commands.ts` until step 14, because memory forks use it. The
  replay of checkpoints in a receiving move until step 16, which replaces the header that needs it.
- **Deletes:** the kind `imp.create`, `create-restored-imp.ts`, `remove-cut-off-restore.ts`,
  `updateImpCommitted`, a restore's replay of checkpoints, and the disk fork's exemption.
- **You notice:** a cut fork leaves no half-made imp. A release from before step 6 can't restore a
  backup that this one made.
- **Proof:** a kill at each point of a create. The upgrade refuses a planted `imp.create` that is
  still open.

### 14. Memory forks

- **Builds:** a capture with memory, and a create from it.
- **Then the core runs a whole life.** A start comes first, with the hooks `beforeStart`,
  `afterStart` and `afterSlotFreed`. A wake, which waits for the same hooks, a sleep and the
  matching of imps after a restart follow. Their decisions move from `imps/imps` to
  [life](./core/life.md) and [the state](./core/the-imp.md#the-status-of-an-imp), and their steps
  from `vm/runtime`.
- **Last, `vm` holds only drivers.** The templates of booted VMs go behind `VmDriver.templates`, and
  the [older VM page](./vm-runtime.md) is merged and deleted. What is left in `vm` implements
  `VmDriver`, `GuestDriver` and the rest of the [drivers](./core/drivers.md).
- **Deletes:** the kind `vm.fork-memory` and the use of its column `memory_fork_pending`,
  `make-memory-fork.ts`, `create-memory-forked-imp.ts`, the second create in `imp-commands.ts`, the
  last exemption, the life operations in `vm/runtime`, and each decision about a start, a wake or a
  sleep in `imps/imps`. What moves and image restores still read of `imp-ops/imp-import` moves into
  their folders.
- **You notice:** a memory fork takes one more clone, and its files show in the disk use.
- **Proof:** the memory fork suite on real Firecracker, with its time beside the old one's. A search
  finds one insert into `imps`. The core alone creates, starts, wakes, sleeps, stops, restores and
  removes an imp, with an empty feature list. The wake comparison passes before the wake moves in.

### 15. Access, grants and the network at a start

- **Builds:** the services [access](./services/access.md),
  [secrets and grants](./services/secrets-and-grants.md),
  [network policy](./services/network-policy.md), [programs](./services/programs.md) and
  [host identity](./services/host-identity.md), and the
  [credential broker](./features/credential-broker.md). Each puts what it does at a start behind the
  hooks of step 14.
- **Migrates:** the policy columns and the grants, to the tables of their parts, and `trust_pending`
  to `broker_trust`. A lease of a slot gains the state `leaving`. The firewall's rules are compared
  with the ones in force before the first imp starts.
- **Deletes:** the egress and exec fields of `ImpContext`, and the holders in `create-impd.ts` that
  serve them.
- **You notice:** a policy change says which connections are still open.
- **Proof:** for each imp on a copy of a real host's database, the rules before and after are equal.
  The egress and isolation suites pass.

### 16. Moves

impd has one form of a move, the [new copy](./features/moves.md). No move is open during the
upgrade, and moves stay off until every host runs this release, so no code reads the old form.

- **Builds:** [phases, the loop and the second export](./features/moves.md). The receiver comes
  first, then the sender.
- **Migrates:** the tickets that have ended gain their last phase, so that a
  [rollback](./features/host-upkeep.md#moving-a-host-to-another-release) can still find a hand-over.
- **Deletes:** the kinds `move-start`, `move-receive`, `artifact-publish` and `artifact-fetch`, the
  old header with its reader and its history, the replay of checkpoints, the read records and the
  `moveSets` flag.
- **You notice:** a move to a full host is refused while the imp still runs.
- **Proof:** each kill point on either host, once and twice, between two real hosts on this build.
  An imp goes there and back with its checkpoint.

### 17. The other folders, and the API

- **Builds:** each part that is left, one at a time, with its page. They are the services
  [images](./services/images.md) and [wake proxy](./services/wake-proxy.md), and the features image
  builds, templates, checkpoints, forks, backups, HTTPS, tailnet names, public exposure, commands,
  sessions, SSH, guest services, tunnels, idle sleep, watchdog, sign-in, telemetry, host upkeep,
  events and operations, dashboard, MCP and the imps API. Then the
  [answers with an operation](./core/public-api.md#which-calls-answer-when), one group of calls at a
  time, with every client in the same change.
- **Migrates:** each part's columns to its own table.
- **Deletes:** `create-impd-imps.ts`, `create-impd-services.ts`, `create-impd-moves.ts` and the
  table of tickers.
- **You notice:** calls answer with an operation, and a send with its ticket. The CLI waits for the
  end, as it does now.
- **Each folder ends on the strict import rule:** a part imports its own files, and what the core
  and the services offer. Delete the part's list of exceptions when its folder comes off the old
  code. `platform` keeps the database, the logs and the config, and
  [knows nothing about imps](./core/features-and-wiring.md#the-bottom-layer).
- **Proof:** the upgrade script of this build on a host with the last release.

### 18. Clear out

- **Deletes:** the old stage names, the unread columns and tables, the old import zones and the list
  of old paths. The upgrade converts what a host holds, and [refuses](#work-that-is-still-open) what
  is still open.
- **You notice:** nothing.
- **Proof:** the list of old paths is gone. The upgrade test passes from `v9.0.0-rc.16`, there and
  back.

## The riskiest step

Step 12. The mark that it replaces is what keeps one imp from running on two hosts, or from being
removed on both. A wrong claim loses an imp, a migration makes the change, and the copy that leads
back knows nothing of a move that ended since. These checks guard against that:

- The upgrade script and the start both [refuse](#work-that-is-still-open) while a move is open.
- The migration converts no move. A row that belongs to one stops it, so a wrong guess can't lose an
  imp.
- The start after the migration counts claims by owner beside the marks they came from, and stops
  when the numbers differ.

## When to stop

Ship nothing more, and take it to the owner, when:

- a feature of the trial in step 4 needs a cast or raw SQL
- a step fails its proof twice
- the median wake is more than 10% slower, or the added commits cost more than 5 ms each
- the upgrade test, or a real host, shows an imp that no longer matches its record
- a step needs an old path that an earlier step deleted
- old and new ways to do one thing have lived together for three steps, but for what a step names
  under "Keeps"

The steps merged so far stay. Steps 4, 9, 14 and 17 are the best places to rest, because there no
job has two ways to do it, except those that the next step names.

## Designer's calls and assumptions

- One release, with moves off and both databases copied, replaces a chain of releases that each read
  the forms of the one before. Going back means putting a copy back, and nobody keeps readers for
  hosts that are upgraded together.
- Leases come first among the parts, since they are small and use a hook, a table and a turn.
- Old marks stay in the database for some steps. Without them there is nothing to compare the claims
  with.
- The designer assumed that nothing outside impd reads the columns that leave. The builder searches
  `deploy/` and `scripts/` first.

## Accepted risks

- A host that goes back with its copy loses the rows written since. The operator reads this in the
  upgrade's own output, and the disks are there to adopt.
- After such a return, what was removed during the trial is still listed, and its files are gone. A
  restore of it is refused with the reason, and an imp with no disk is in `error`. The upgrade's
  output says so. Keeping every removed file until a release is accepted could fill the disk.
- An upgrade waits for a person when work is still open. The operator reads which work, and how to
  settle it.
- Moves are off from before the first upgrade until after the last one. Whoever asks for a move
  meanwhile is refused, and asks again later.

## Done when

- [ ] Each step's proof passes, on the fake guest and where it says so on real hosts.
- [ ] The upgrade test has passed from `v9.0.0-rc.16` to this one, and back by the way the table
      names.
- [ ] The upgrade refuses, names the imp and changes nothing, for an open move on either host and
      for open work of each kind that is dropped.
- [ ] The list of old paths is empty and deleted.
- [ ] `keep-running`, `keep-sleeping` and `keep-stopped` are on each rehearsal host after the
      upgrade, with their checkpoints, and the digests of their files are the ones written down
      before it.
