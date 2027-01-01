# How impd starts and stops

This page settles the order in which impd starts, recovers, takes over running VMs and stops.

Guests outlive a restart of impd, and so does work that a crash cut in the middle. The order has to
settle each imp before anyone can ask for it, and one long restore must not keep the API shut. The
core owns the order. A feature gets three places in it, and no feature knows the others.

```mermaid
flowchart TB
  build["build: settings, database, parts"] --> disks["disks"]
  disks --> before["beforeImps of each part"]
  before --> net["guest networks and memory charges"]
  net --> cut["cut starts, sleeps, stops and captures end"]
  cut --> match["each row meets its VM"]
  match --> claims["each claim meets its owner"]
  claims --> after["afterImps of each part"]
  after --> open["open of each part"]
  match -.->|"in the background"| long["cut creates, restores, growths, removals"]
```

## Start

```ts
// start-impd.ts, the composition root
const settings = loadSettings(env); // refused: every problem at once, each with its variable
const host = await readHostIdentity(settings.core.dataDir); // before the database
const database = await openDatabase(settings.core.dataDir, MIGRATIONS); // the core's and the parts'
const reservedLabels = readReservedLabels(settings); // such as the API's own
const core = createCore({ database, drivers, clock, settings: settings.core, reservedLabels });

await core.start(createParts({ core, drivers, host, settings, nowMs: clock.now, log }));
```

| Step              | What happens                                                                                                                                                                                                 | Why here                                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| 1. build          | signals, settings, checks of the host's kernel, the export of telemetry, the data folder, the database and its migrations                                                                                    | a host that can't run imps is refused before anything changes                                                           |
| 2. check the list | the tables and columns in the database are compared with those that the parts declare                                                                                                                        | a wrong list changes nothing on the host                                                                                |
| 3. disks          | the core reads the open work, and then calls `DiskDriver.start` with it and the live imps and files                                                                                                          | a VM that is taken over needs its disk; a stage of open work stays                                                      |
| 4. `beforeImps`   | the host's IPv6 plan, the core, the firewall with the resolver for guests, and every part are made, in that order; the owners and foreign keys of each part's tables are checked; then each part's hook runs | a part is made with the core, and the core with the IPv6 plan and the disks; a hook of a cut wake may need the firewall |
| 5. networks       | `NetworkDriver.restoreAll`, then the memory of running guests is charged                                                                                                                                     | a cut wake needs its network, and must see the memory that is taken                                                     |
| 6. cut work       | the core takes the turn of each imp with open work; starts, sleeps, stops, restarts and captures run until they end or are parked, all at once, and so does a boot inside other work                         | nobody gets between a kill and its recovery                                                                             |
| 7. match          | each other row is compared with `VmDriver.adoptVms`; a VM that no row and no open work names is stopped; each row gets the size of its disk                                                                  | after step 6, a VM that is left belongs to its row or to nobody                                                         |
| 8. long work      | cut creates, restores, growths and removals go on in the background, still in their turns                                                                                                                    | they can take minutes                                                                                                   |
| 9. claims         | `recover` for each claim whose imp has no open work, in the order of the list                                                                                                                                | the imp is settled, and nobody else can touch it                                                                        |
| 10. `afterImps`   | each part's full pass; then the parts' own stored work goes on                                                                                                                                               | a part reads imps that are true                                                                                         |
| 11. `open`        | listeners, one part after another, the API among them; then the loops                                                                                                                                        | a caller arrives only after all that                                                                                    |

**Taking over a VM** changes no row when the VM lives, even if its guest doesn't answer yet. Its
limits are set again, since they lived in the old process. A guest that a cut sleep left paused goes
on, or waits paused when there is no memory for it. A row whose VM is gone is written as stopped
with the cause, and with a [fault of the host's kernel](./life.md#the-kinds-of-work) when there was
one. A VM that won't stop puts its imp in `error` with its VM named, so nothing boots beside it.

**The size of each disk** is read from the disk driver, for each imp without open work. When it
isn't the size on the row, the start writes the real one, as the fact
[`disk-measured`](./the-imp.md#the-status-of-an-imp), and logs both. They differ after a copy of the
database is put back, since the disk may have grown or been restored after the copy was made. A disk
that is missing puts its imp in `error`. A copy of the database also lists saved files as they were.
[The way back](../route.md) says what that costs.

### Limits on a start

- `beforeImps`, `afterImps` and `open` have no limit, since a host without its firewall must not
  serve. Every 10 seconds the log names the part that impd waits for. One that throws ends the
  start.
- All calls of `recover` share 30 seconds. Those that need longer go on in the background, because
  the claim keeps everyone else off. One that throws leaves the claim, is logged, and runs at the
  next start.
- `recover` for an imp with open work runs when that work has ended.
- `afterImps` never waits for an imp with open work, and no part waits for another host before
  `open`. A cut fetch of a move goes on with the loop of moves, after step 11.
- A hook may run from the end of step 4 on, so a part can answer its hooks before its `afterImps`.

### Ready

`/health` answers as soon as the API listens. `ready` turns true when `core.start` has returned and
the default image is there or has failed. The images service gives the second condition as
`isReady`, and the health route of [host upkeep](../features/host-upkeep.md) joins the two. API
calls are served before that.

Work that this impd doesn't know is **parked**, as [life](./life.md) says. impd is ready all the
same, as one imp must not keep a host down. The log names each parked imp at every start, and every
change that needs a turn answers `PARKED`, except a removal, so an agent can install a release that
knows the work, or remove the imp. `warnings` in the health answer counts the parked operations.

**Another version of impd** meets running VMs when somebody starts it by hand after a stop with
SIGHUP. The upgrade script never does that: it stops impd with SIGTERM, so the imps sleep first. A
driver reads the records of the release before it, so such a start takes the VMs over too.

### A start that fails

impd closes what it opened, in reverse, leaves every VM running, and exits with an error. Its
supervisor starts it again. Every step is safe to run twice.

## Settings

Each part's folder holds the schema of its own settings. `loadSettings` joins them, and hands each
part its own section and no more.

| Whose                              | Settings                                                                         |
| ---------------------------------- | -------------------------------------------------------------------------------- |
| the core                           | data folder, limits on memory and swap, disk reserve, templates of booted VMs    |
| a driver                           | storage backend, Firecracker and its jail, page sharing, guest network and DNS   |
| a feature or a service             | all that only it reads, such as the idle time, the ports of SSH, backups         |
| the composition root, across parts | two ports that clash, settings for tests on a real host, the export of telemetry |

- A set that is wrong is refused before step 1 changes anything. The refusal lists each problem, and
  never shows the value of a secret.
- An empty value counts as unset.
- A feature that is switched off [ends what it holds](./features-and-wiring.md#the-list), and
  refuses new work. A host that takes no more moves still ends those under way.
- A setting is read once. A file that a setting names may be read again.
- `impd --network-env` parses the guest network's section alone, since it runs before the rest is
  known.

## Stop

```ts
await core.stop({ sleepImps: true }); // SIGTERM and SIGINT: the container goes, and the VMs with it
await core.stop({ sleepImps: false }); // SIGHUP: the VMs run on, and the next impd takes them over
```

| Step          | What happens                                                                                                        | Limit                                    |
| ------------- | ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| 1. `stopping` | the signal ends every wait of a part; followers hear no more; loops start no pass, and the one under way ends       | 10 s                                     |
| 2. close      | what each `open` returned, in the reverse order of the list; consoles close with "restarting" before any imp sleeps | 40 s for one part, 50 s for all together |
| 3. imps       | nobody gets a new turn. With `sleepImps`, every imp with a VM goes to sleep; without, the turns under way end       | what is left                             |
| 4. work       | stored work stops where it is and stays open; nothing more is written about it                                      | 5 s                                      |
| 5. disks      | a clean-up under way ends                                                                                           | 5 s                                      |
| 6. database   | the composition root closes it, and then the export of telemetry                                                    | 5 s                                      |

- The whole stop has 100 s. The container allows 120 s and the service 150 s.
- A step that fails or runs out of time is logged by name, and the next one runs.
- A stop is no cancel. Once `stopping` fires, the runner drops the failure of any step or undo, so
  the work is neither failed, undone nor parked, and the next start goes on with it. A step that
  ends well is still recorded. One try to sleep, wake or boot a VM is different. When it fails, it
  ends as it does at any other time, so impd never leaves a VM half asleep or half booted. The work
  that asked for it stays open.
- An imp whose work was cut takes no other work before the next start. A caller that waits for that
  work, or for the turn of its imp, gets `SERVICE_UNAVAILABLE`.
- A sleep of step 3 asks `beforeStop` with `how: 'shutdown'`. A refusal doesn't count, a lease
  included. So a part's hooks must work after its close: that is where the last output of a session
  is saved.
- An imp that has a VM sleeps even when it is claimed, since its VM would die with the container.
  Its owner finds it asleep.
- When a sleep hasn't ended in time, `stop` answers `isDone: false`. Steps 4 and 6 are then left
  out, and the composition root exits with an error and never closes the database, so a late write
  isn't refused.
- A second signal changes nothing. A signal during a start ends the start after its current step,
  and then stops. Before step 7 nobody knows which VM belongs to whom, so nothing sleeps.

## One start after a kill

impd died while `web` woke, `db` was being restored, and `job` was on its way to another host.

1. Step 3 keeps the stage of `db`'s restore, because its open work names it.
2. Step 6 takes the turns of `web` and `db`. The wake of `web` finishes or is undone, and its hooks
   run, although the wake proxy isn't open.
3. Step 7 finds `job` stopped and claimed, and leaves it alone.
4. Step 8 lets `db`'s restore go on. It holds the turn, so a request for `db` waits.
5. Step 9 hands `job` to the moves feature, which reads its ticket and keeps the claim.
6. Step 11 opens the API, perhaps a minute before `db` is back.

## What happens when

| In the middle of… | impd is killed                               | the host reboots                                | a signal arrives                     | another version of impd starts next      |
| ----------------- | -------------------------------------------- | ----------------------------------------------- | ------------------------------------ | ---------------------------------------- |
| build             | runs again                                   | runs again                                      | the start ends                       | an older one refuses a migrated database |
| steps 3 to 7      | runs again; an undo starts with the cut step | no VM is left, and each row is written so       | ends after the step; no imp sleeps   | unknown work is parked                   |
| steps 8 to 11     | the same                                     | the same                                        | a full stop, and the open work stays | the same                                 |
| closing           | the next start takes over every VM           | imps with no saved memory boot cold             | nothing                              | takes over every VM                      |
| the sleeps        | each sleep is finished or undone             | those that committed wake, the others boot cold | nothing                              | finishes them if it knows their steps    |

A full disk ends a start in step 1 or 3 with an error that names the folder. During a stop it fails
the sleep of one imp: its guest runs on until the container goes, and it boots cold.

## What holds the order

| Rule                                 | Held by                                                       | It can't see                             |
| ------------------------------------ | ------------------------------------------------------------- | ---------------------------------------- |
| a part acts only in its three places | a type: `Feature` has no other                                | work begun while the part is made        |
| nothing listens before `open`        | a test tries every port after each step                       | an outgoing connection                   |
| nobody gets an imp with open work    | the turn, taken in step 6                                     | nothing known                            |
| the steps run in this order          | a test compares the names of the steps that ran with the list | order between parts, which is the list's |

## Behaviour kept and changed

| Behaviour                                                   | Here                                     | Test                                                          |
| ----------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------- |
| cut work ends before rows meet their VMs                    | kept, for starts, sleeps and stops       | `create-impd.test.ts`                                         |
| a guest that runs is taken over, though its agent is silent | kept                                     | `recover-restart.test.ts`, `recover-chaos.test.ts`            |
| a restart in place puts no imp to sleep                     | kept                                     | `stop-impd.test.ts`                                           |
| a failed or slow step of the stop holds up no other         | kept                                     | `stop-impd.test.ts`                                           |
| ports close when a later step of the start fails            | kept                                     | `create-impd.test.ts`                                         |
| a fetch from another host ends before the API opens         | changed: it goes on after                | the builder writes "it opens while a fetch goes on"           |
| stored work of an unknown kind ends as failed               | changed: it is parked                    | the builder writes "it starts with work that it doesn't know" |
| signals are handled once the start has ended                | changed: from the first line             | the builder writes "it stops in order during a start"         |
| a moving imp is passed over when impd stops                 | changed: it sleeps if it has a VM        | the builder writes "it puts a claimed imp with a VM to sleep" |
| telemetry hears of the sleeps of a shutdown                 | changed: at the next start, from the log | the builder writes "it exports the sleeps of the last stop"   |

## Builder decides

- the names of the steps in the log
- how many imps go to sleep at once
- how a part's settings schema is joined to the others

## Designer's calls and assumptions

- 40 s for one close is inherited: a token exchange may take 30 s, and its new token must be stored.
  The 50 s for all of them is chosen, and leaves the sleeps at least 25 s.
- The 30 s for `recover` is chosen. When a test on a host with many claims needs longer, raise it.
- A part that fails to open ends the start, unless its page says that it tries again.
  [SSH](../features/ssh.md#what-it-keeps), [HTTPS](../features/https.md) and the ports of the
  [wake proxy](../services/wake-proxy.md) do: impd runs on without them and gives a warning, since
  other ways in still work.

## Accepted risks

- A host with many large imps may not put them all to sleep in the time that is left. Those left
  boot cold. The log names each, and the imp shows why it booted cold.

## Done when

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`, except those in `services/daemon/e2e/`.

- [x] "it runs the steps in order" compares the steps of a start with its table, in
      `impd/impd-startup-steps.test.ts`. The claims wait for the turns of the long work:
      `it hands claims to their owners only once the cut work has the turns of its imps` in
      `impd/start-long-work.test.ts`
- [x] The steps of a stop run in the order of its table, and what each `open` returned closes in
      reverse: `it calls the stop of every part once, in order` in `impd/stop-impd.test.ts` and
      `it runs each phase in registration order and closes successful opens in reverse on failure`
      in `impd/create-impd-lifecycle.test.ts`
- [x] After a kill as a step of a start begins, for each step but the long work, impd starts again
      and every imp matches its row: `it recovers from a kill at the step %s of a start` in
      `impd/create-impd.test.ts`
- [x] The same passes for a kill in the middle of a step that changes files or the network, and in
      the long work while a cut create goes on:
      `it recovers from a kill $moment $method in the step $step of a start` in
      `impd/impd-startup-steps.test.ts`
- [x] An imp matches its row after a kill just before and just after each transaction of the match
      commits: `it keeps a running guest when impd dies in write $stop $moment of its restart`,
      `it goes on with the $left guest that a cut wake left when impd dies in write $stop $moment of its restart`,
      `it stops the VM of a cut wake that never loaded, and keeps the memory, when impd dies in write $stop $moment of its restart`
      and
      `it leaves an imp whose guest ran from its memory and died to boot cold when impd dies in write $stop $moment of its restart`
      in `core/life/match/create-matching.test.ts`
- [x] "it writes the size of a disk that differs from its row" passes with a database from before a
      growth and from before a restore, in `core/life/grow/measure-imp-disk.test.ts`
- [x] "it opens while a restore goes on: the API answers, and a call on that imp waits" passes, in
      `core/life/restore/create-restore-operation.test.ts`
- [x] "it opens although a claim’s recovery hangs, once 30 seconds of its clock have passed" passes,
      in `impd/create-impd.test.ts`
- [x] A signal at each step of a start but the long work ends the start after that step. A cut wake
      is finished by that start or by the next, and neither parks it:
      `it ends the start after $step on $signal and ignores $next` in `impd/run-impd.test.ts` and
      `it goes on with the work of a start that a signal ended at the step %s, and parks none of it`
      in `impd/create-impd.test.ts`
- [x] The same passes for a signal in the long work of a start, and for each other kind of cut work:
      `it settles $kind cut in $cutStep when a signal ended a start at the step $step, and parks none of it`
      and `it goes on with a cut create whose disk fails once a signal ends the start` in
      `impd/impd-startup-steps.test.ts`, and
      `it goes on with a create whose boot fails once impd is stopping` and
      `it refuses a call that waits behind a restore that a stop of impd cuts` in
      `impd/create-impd.test.ts`
- [x] Consoles and tunnels close before imps sleep:
      `it closes a live exec with 1012 and releases its guest use before shutdown sleep` in
      `features/commands/create-commands.test.ts` and
      `it closes a live tunnel with 1012 and gives back the use before shutdown sleep` in
      `features/tunnels/create-tunnels.test.ts`
- [x] The database stays open for a late sleep:
      `it leaves the database open while a sleep still runs at the deadline` in
      `impd/stop-impd.test.ts` and `it lets a sleep that outlives the stop write its final record`
      in `impd/create-impd.test.ts`
- [x] On real Firecracker, a guest's process has the same start time after a restart in place:
      `it re-adopts running VMs across an impd restart, wakes a sleeper and restores a checkpoint, then sleeps every imp across a reboot`
      in `services/daemon/e2e/recover-restart.test.ts`
