# How today's impd becomes this design

Change impd in place. Test each of the 18 steps as an upgrade on disposable hosts. Publish
[the changes together](#releases-and-hosts) where the old and new hosts can still work together.
[The plan](./plan.md) says which pieces can run side by side.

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
  The rules below protect stored imps, disks and backups, and an imp on its way between two hosts.

### Read first, write later

Before writing a new form, give the preceding release a reader or a way to leave it alone. For
database migrations, test the complete upgrade from the preceding release and the return with a
copy. An older daemon must refuse a newer database before it changes anything.

- A reader of an old form goes in a release of its own, and only in step 18. That release looks for
  the old form before it migrates anything. When it finds one, it refuses to start, and names the
  release to install first. A host that skips releases may have to install an intermediate one.
- The readers of older backups never go: a backup may be the last copy. Its copy of the database is
  optional, and no restore of an imp needs it.

### Stored state

- When the SQLite worker exits unexpectedly, impd logs the loss and exits. The supervisor restarts
  impd. A commit may have reached disk before the worker lost its reply. Recover from the rows on
  disk before retrying work or undoing it.
- Run each migration in a transaction. One that can't must be safe to run twice.
- Keep each migration in its own change. Test an interrupted upgrade at every migration boundary.
  Compare the final state after the whole batch with the state after the individual upgrades.
- A migration that meets a row it can't map stops the start and names the row. It never guesses.

### An upgrade, and the way back

An upgrade puts running imps to sleep, copies the database and replaces the container. So a VM never
runs on under another release.

| Before the upgrade the imp is  | After it                                                                        |
| ------------------------------ | ------------------------------------------------------------------------------- |
| running                        | asleep with its memory, and wakes at the next request                           |
| running, when its sleep failed | the script stops before it replaces anything; imps that it put to sleep stay so |
| running, when the host was cut | stopped, with the cause, and boots cold                                         |
| sleeping                       | asleep; it boots cold only when Firecracker, the kernel or the CPU rule says so |
| stopped                        | stopped                                                                         |
| in the middle of stored work   | the new release finishes the work, or [parks it](./core/life.md#parked-work)    |
| in the middle of a move        | the move goes on, under the rules it began with                                 |

Checkpoints, images and session logs stay where they are. There are three ways back:

- **Image:** put the old image back. The database is unchanged. Open work of a kind that the old
  release doesn't know is parked there, from step 2 on, and goes on when the new release returns.
- **Copy:** the database has moved on, and an older impd refuses it. Put the old image and the
  [copy of the database](./features/host-upkeep.md#moving-a-host-to-another-release) back. Every row
  written since is lost. An imp made since is a disk that no row names, and
  [clean-up](./core/files-and-checkpoints.md#what-removes-files) keeps it. What was removed since
  stays removed: the copy may list a checkpoint whose files are gone, or an imp with no disk.
- **None:** a move that handed over an imp cannot be undone by restoring the database. During a
  trial, keep moves off until you decide to keep the release. Follow the
  [handover checks](./features/host-upkeep.md#moving-a-host-to-another-release) for every saved imp,
  including one whose move began after the copy. Never start a second copy of an imp whose ownership
  is uncertain.

After a copy is put back, the start compares the size of each disk with its row and writes the real
one. A sleeping imp in the copy may have woken since. The file beside its memory says so, and
[it boots cold](./core/life.md#the-kinds-of-work).

### Releases and hosts

After the last fixes, group changes into four release candidates. Cut each candidate before merging
work reserved for the next one.

| Release        | What to include                                                                                                                                 | Before the next release                                                                                |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Prepare        | Steps 1 to 7, including parking unknown work and reading both backup formats. Protect old handovers and retain ownership evidence for rollback. | Every host preserves stages on restart and reads a backup made by the next build.                      |
| Rebuild        | Steps 8 to 15, moves through 16.3 and the pieces of 17 that can run without the new sender. Accept both move formats. Send the old one.         | Every host answers `check`. Verify claims against old marks and proposed deletions against real files. |
| Switch senders | 16.4, the remaining pieces of 17 and the report in 18.1. Keep both readers.                                                                     | Every host sends the new copy and reports no old forms or open work that requires them.                |
| Clear out      | 18.2. Remove readers and columns only after the report is clear.                                                                                | Check the upgrade from the preceding release and restore an old backup.                                |

Keep automatic file removal off for the rebuild trial. Run each intermediate build against the
previous build on disposable hosts. At each release boundary repeat the tests from the last
published release without installing intermediate builds.

1. Test the complete upgrade and the way back. If any step needs a database copy, use the copy for
   the whole batch. Hold publication if that rehearsal fails.
2. Install it on the trial host. A **trial** lasts 24 hours at least, and until that host has slept
   and woken imps, forked one, restored a checkpoint, built an image, ended a backup run and
   restarted.
3. Once you have decided to keep the release, move a fourth imp from the trial host to the host on
   the preceding release and back. Check its file and checkpoint after each move. A refusal fails
   this trial.
4. Install it on the other hosts, one at a time.

The proofs need two hosts with KVM on one tailnet, one with XFS and one with ZFS. One of them is the
trial host. Before publishing the preparatory release, make three imps on it: `keep-running`,
`keep-sleeping` and `keep-stopped`. Give each a checkpoint and a file whose digest you write down.
They stay there through every release. At the end of each trial, check their state, their files and
their checkpoints.

Hosts on the same or adjacent releases can move an imp in either direction. The source chooses what
to send by the calls it makes. It never compares release numbers.

| Source sends | Target accepts                      | Result                                  |
| ------------ | ----------------------------------- | --------------------------------------- |
| old header   | old header, with or without `check` | move by the old rules                   |
| new copy     | `check` and the new copy            | move after `check` succeeds             |
| new copy     | old header only                     | `PEER_TOO_OLD` before the claim or stop |
| old header   | new copy only                       | unsupported pair after skipped releases |

A source that sends the new copy never falls back to the old header. When a sleeping imp's facts
rule out a warm move, the source gives the reason and leaves it asleep. `--stop` requests a cold
move.

### The tests that each step passes

- The upgrade test of step 1, from the preceding build, with open work and an open move.
- The way back that the step promises, run and not read.
- For steps 3, 7, 10, 14 and 15, the wake comparison on real Firecracker, with the two builds waking
  in turn. Compare with the release before, and with the last one before step 1, so small losses
  can't add up unseen.
- The step's own proof, below, and the "Done when" lines of its page that it makes true. A line that
  needs a move or a backup is ticked at the step that builds that.

## The steps

"Needs" says which steps come first, and leaves out what another needed step already needs. A piece
of work may start earlier, as the plan says.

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
| 12. Claims                                             | 11     | the marks on imps become claims     | copy     |
| 13. One create                                         | 10, 12 | a new kind of work, a new backup    | image    |
| 14. Memory forks                                       | 13     | a new kind of capture               | image    |
| 15. Access, grants and the network                     | 14     | columns become tables               | copy     |
| 16. Moves                                              | 15     | tickets gain a phase                | copy     |
| 17. The other folders, and the API                     | 16     | columns become tables, one per part | copy     |
| 18. Clear out                                          | 17     | old columns and tables go           | copy     |

### 1. Tests that judge the rest

- **Builds:** the fake guest, held to one contract with the real agent. A test that starts the last
  release on a data folder, leaves imps, checkpoints, open work and an open move there, and starts
  this build on it. The same test puts the old image and the copy back. A wake comparison of two
  builds.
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
- **Install it on every host before step 8.** A release that doesn't know the work of step 8 has to
  leave its stages alone, or going back would cost the disk.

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
  `parseCopy`. `parseCopy` reads the move header, the backup manifest and the new copy. The names
  and forms of the parts are fixed here, over today's tables. Senders still write the old forms.
- **Deletes:** the five lists of fields that are written by hand.
- **You notice:** a fork keeps its main port and says what it left behind.
- **Proof:** an imp whose every field differs from its default goes through each copy. A stored
  header and manifest of each release since 9.0.0 are read.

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
  their work, and a swap proves that the disk in place is the one that was staged. The start still
  finishes a stage with the old name by the old rule.
- **Deletes:** `restoreImpDisk`, its halt callback and the restore branch of
  `checkpoint-service.ts`.
- **You notice:** a restore that was cut goes on. One whose swap failed leaves the imp running on
  its old disk. The operation can be followed.
- **Proof:** the kill test at each stored write and driver call, on real XFS and on real ZFS, with a
  cancel at each point and a boot that fails.
- **Way back:** to step 2 or later. To go back further, finish each open restore and
  [restore the database copy](#an-upgrade-and-the-way-back).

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
- **You notice:** a start that finds no room in 60 seconds says so.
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
- **Migrates:** the move mark, the open ticket and the open `move-start` to one claim with the
  ticket's ID. A staged imp to a hidden claim. The builder kind to a claim of images. The marks stay
  in their old columns, unread, until step 18.
- **Keeps:** the steps of `move-start` and `move-receive`, by name and in order. What they do
  changes from a mark to a claim.
- **Deletes:** `move-transitions.ts`, `isMove`, `destroyStagedImp`, `is-staged-for.ts`, each check
  of the mark or the kind outside its owner, and the storage gate.
- **You notice:** clean-up no longer waits for a backup.
- **Proof:** the upgrade test from each phase of a move, on either host, ends with one usable imp.
  In the rebuild release, automatic clean-up logs what it would remove and removes nothing.

### 13. One create

- **Builds:** [`imp.new` and `createImp`](./core/the-imp.md). The API comes first, then disk forks
  as capture and create, templates, builders, restored backups and staged moves, one at a time.
  Backups write the new copy.
- **Keeps:** the second create in `imp-commands.ts` until step 14, because memory forks use it. The
  replay of checkpoints in a receiving move until step 18, because some sources still send the old
  header.
- **Deletes:** `create-restored-imp.ts`, `remove-cut-off-restore.ts`, `updateImpCommitted`, a
  restore's replay of checkpoints, and the disk fork's exemption.
- **You notice:** a cut fork leaves no half-made imp. A release from before step 6 can't restore a
  backup that this one made.
- **Proof:** "it finishes a create that the release before stored", and a kill at each point of a
  create.

### 14. Memory forks

- **Builds:** a capture with memory, and a create from it. The templates of booted VMs go behind
  `VmDriver.templates`, and the [older VM page](./vm-runtime.md) is merged and deleted.
- **Keeps:** the kind `vm.fork-memory` and its column `memory_fork_pending`, until step 18. A fork
  that the release before began still needs both.
- **Deletes:** `make-memory-fork.ts`, `create-memory-forked-imp.ts`, the second create in
  `imp-commands.ts` and the last exemption, but for what an open fork of the old kind runs. What
  moves and image restores still read of `imp-ops/imp-import` moves into their folders.
- **You notice:** a memory fork takes one more clone, and its files show in the disk use.
- **Proof:** the memory fork suite on real Firecracker, with its time beside the old one's. A search
  finds one insert into `imps`, but for the old kind's.

### 15. Access, grants and the network at a start

- **Builds:** the services [access](./services/access.md),
  [secrets and grants](./services/secrets-and-grants.md),
  [network policy](./services/network-policy.md), [programs](./services/programs.md) and
  [host identity](./services/host-identity.md), the
  [credential broker](./features/credential-broker.md), and the hooks `beforeStart`, `afterStart`
  and `afterSlotFreed` that they need.
- **Migrates:** the policy columns and the grants, to the tables of their parts, and `trust_pending`
  to `broker_trust`. A lease of a slot gains the state `leaving`. The firewall's rules are compared
  with the ones in force before the first imp starts.
- **Deletes:** the egress and exec fields of `ImpContext`, and the holders in `create-impd.ts` that
  serve them.
- **You notice:** a policy change says which connections are still open.
- **Proof:** for each imp on a copy of a real host's database, the rules before and after are equal.
  The egress and isolation suites pass.

### 16. Moves

In the preparatory release, protect [old transfers](./features/moves.md) against a withdrawal of
rights before handover. In the rebuild release, migrate tickets and add the receiver. The sender
changes only after every receiver answers `check`. Ship the CLI and source together. Upgrade the CLI
before using `--stop` so the source checks the target before discarding memory.

- **Builds:** [phases, the loop and the second export](./features/moves.md).
- **Migrates:** tickets gain a phase. An open `move-start` or `move-receive` ends by its own rules.
  Only an `open` without a ticket still begins a `move-receive`.
- **Keeps:** the reader of the history, the replay of checkpoints and the read records until
  step 18. Use the history to replay checkpoints for an old header. Keep the records for transfers
  still using that header.
- **Deletes:** the start of a `move-start`, and the writer of the history.
- **You notice:** a move to a full host is refused while the imp still runs.
- **Proof:** each kill point on either host, once and twice, between two real hosts. Each pair in
  the table of [releases and hosts](#releases-and-hosts). Send from the first upgraded sender to a
  host on the rebuild release. Verify that it answers `check` and takes the new copy. Send the imp
  back with the old header and verify the new sender replays the checkpoints.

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
- **Proof:** the upgrade script of this release on a host with the one before.

### 18. Clear out

Report old forms and open work when the sender changes. The cleanup release refuses to start on one,
as [read first, write later](#read-first-write-later) says. So no work is parked for good because
its kind was dropped.

- **Deletes:** the kinds `imp.create`, `vm.fork-memory`, `move-start` and `move-receive`, the old
  stage names, the old header with its history, the replay of checkpoints and the read records, the
  unread columns, the old import zones, the list of old paths and the `moveSets` flag. Before the
  flag goes, the sender release makes the CLI accept a peer that supports `check` without the flag.
  An old CLI that requires `moveSets` refuses before `--stop`.
- **You notice:** a host that skipped a release is told which to install.
- **Proof:** the list of old paths is gone, and the upgrade test passes from the sender release.

## The riskiest step

Step 12. The mark that it replaces is what keeps one imp from running on two hosts, or from being
removed on both. A wrong claim loses an imp, a migration makes the change, and the copy that leads
back knows nothing of a move that ended since. So:

- The upgrade script refuses to start while a move is open, unless you tell it to go on.
- The migration handles open moves all the same, since a host may be upgraded without the script.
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
  under "Keeps" and the readers of old stored work

The steps shipped so far stay. Steps 4, 9, 14 and 17 are the best places to rest, because there no
job has two ways to do it, except those that the next step names.

## Designer's calls and assumptions

- Install the reader before the writer so a downgrade leaves interrupted work intact.
- Leases come first among the parts, since they are small and use a hook, a table and a turn.
- Old marks stay unread for some steps. Without them there is nothing to compare the claims with.
- Assumption: nothing outside impd reads the columns that leave. The builder searches `deploy/` and
  `scripts/` first.

## Accepted risks

- A host that goes back with its copy loses the rows written since. The operator reads this in the
  upgrade's own output, and the disks are there to adopt.
- After such a return, what was removed during the trial is still listed, and its files are gone. A
  restore of it is refused with the reason, and an imp with no disk is in `error`. The upgrade's
  output says so. Keeping every removed file until a release is accepted could fill the disk.
- If a host misses the release that adds `check`, a source that sends the new copy refuses the move
  before stopping the imp. The operator sees `PEER_TOO_OLD` and upgrades the target.
- After the old reader goes, a caller who bypasses the CLI and calls a source that still sends the
  old header can stop an imp before the target refuses it. These hosts are more than one release
  apart. The caller sees the failure, starts the imp at the source and upgrades that host.

## Done when

- [ ] Each step's proof passes, on the fake guest and where it says so on real hosts.
- [ ] The upgrade test has passed between each release and the next, and back by the way the table
      names.
- [ ] Each trial host has moved an imp with its checkpoint to the preceding release and back before
      the second host was upgraded. Neither direction refused the move for lack of support.
- [ ] The list of old paths is empty and deleted.
- [ ] `keep-running`, `keep-sleeping` and `keep-stopped` are on the trial host after step 18, with
      their checkpoints, and the digests of their files are the ones written down before step 1.
