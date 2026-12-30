# A guest that stopped answering

What does impd do when a guest runs and no longer answers?

A guest can hang with its VM still running. Nothing else notices, because the row says `running` and
that is true. After 60 seconds of silence this feature reports the imp, and restarts it when the
operator chose that. It also tells the operator when the host itself needs a reboot.

## What the operator chooses

| `IMP_WATCHDOG_ACTION` | After 60 s of silence that a longer ping confirms                            |
| --------------------- | ---------------------------------------------------------------------------- |
| `report`              | one warning in the log, and `agentSilentSince` on the imp. The default       |
| `restart`             | the same, and a cold start                                                   |
| `snapshot`            | the same, and the guest's memory is kept before the cold start, to look into |

`IMP_WATCHDOG_TIMEOUT_S` sets the 60 seconds. At most three restarts in an hour for one imp: the
second waits 60 seconds after the first, and the third 120 after the second. After that it only
reports, and says so once in the log.

## The code

It follows [guest activity](../services/guest-activity.md), before idle sleep in the list. It has no
table and no procedure.

```ts
export interface WatchdogDeps {
  readonly imps: Pick<Imps, 'openGuest' | 'tryWithImp' | 'followImps' | 'listImps'>;
  readonly files: Pick<Files, 'listFiles' | 'dropFiles'>;
  readonly holds: { readonly buildHolder: (key: string) => Holder };
  readonly transact: Core['transact'];
  readonly nowMs: () => number;
  readonly log: Log;
  readonly probe: (dial: Guest['dial'], limitMs: number) => Promise<boolean>; // the agent's ping
  readonly silentAfterMs: number;
  readonly action: 'report' | 'restart' | 'snapshot';
}

export interface Watchdog
  extends Feature, Required<Pick<ApiPart, 'impFields' | 'listWarnings' | 'listGauges'>> {
  readonly follow: FollowGuest;
}
```

```ts
const follow: FollowGuest = async (imp, seen) => {
  if (seen.kind !== 'silent') {
    endSilence(imp.id); // it answered, or somebody has it: start again

    return;
  }

  const silence = keepSilence(imp, deps.nowMs()); // starts again for another VM

  if (deps.nowMs() - silence.sinceMs >= deps.silentAfterMs && !silence.isChecked) {
    checkInBackground(imp, silence); // one at a time for each imp; the look goes on
  }
};

const check = async (imp: Imp, silence: Silence) => {
  const ask = { id: imp.id, by: 'impd' } as const;
  const guest = await deps.imps.openGuest(ask, { countAs: null, mode: 'now' });

  if (isRefused(guest)) {
    endSilence(imp.id); // such as BUSY: somebody has it

    return;
  }

  try {
    if (guest.vmID !== imp.vmID || (await deps.probe(guest.dial, 5000))) {
      endSilence(imp.id);

      return;
    }

    reportOnce(imp, silence);

    if (deps.action === 'report') {
      setChecked(imp.id); // nothing more to do for this silence

      return;
    }

    if (!mayRestart(imp.id)) {
      return; // the next look asks again
    }

    const done = await deps.imps.tryWithImp(ask, async (held) => {
      if (held.imp.vmID !== guest.vmID || (await deps.probe(guest.dial, 1000))) {
        return null; // another VM, or it answers again
      }

      if (deps.action === 'snapshot') {
        await keepMemory(held); // a failure is logged, and the restart goes on
      }

      return logStart(imp, await held.start({ cold: 'watchdog' }));
    });

    if (isRefused(done) || done === null) {
      endSilence(imp.id);
    }
  } finally {
    guest.end();
  }
};
```

- A silence belongs to one VM. It ends when the guest answers, when a look is `skipped`, when the
  imp has another VM, and when the check finds the imp `BUSY`. The next silence counts from 0.
- A restart that has to wait its 60 or 120 seconds leaves the silence open, so a later look restarts
  the imp as soon as the wait is over.
- It opens the guest before it takes the turn, because `now` answers `BUSY` to whoever has it.
- It ignores uses and leases: a guest that hangs serves neither. The cold start is stored as
  `imp.restart`, so the imp keeps its [leases](./leases.md). `watchdog` is the cause in the imp's
  `coldBoots`, so a client whose session ended can say why.
- A claimed imp is `skipped`, so no restart breaks a move or an image build.
- A dead VM isn't silence. Guest activity repairs its row, and nobody is told.

## Keeping the memory

```ts
const keepMemory = async (held: Held) => {
  const holder = deps.holds.buildHolder(held.imp.id);
  const before = await deps.files.listFiles({ holder });
  const kept = await held.capture({
    kind: 'watchdog',
    hold: { holder },
    disk: 'best-effort', // the guest can't sync, so there is nothing to wait for
    hasMemory: true,
  });

  if (isRefused(kept)) {
    return logNotKept(held.imp, kept); // such as DISK_FULL
  }

  await deps.transact(async (trx) => {
    for (const old of before) {
      await deps.files.dropFiles(trx, { holder }, old.id);
    }
  });

  logKept(held.imp, kept.files.id);
};
```

- Only the newest memory of each imp is kept. It goes when the imp goes: a follower of all imps
  drops the hold, and a full pass in `afterImps` drops the holds of imps that are gone.
- No imp wakes from it. Only impd's own user can read the files, on the host.
- Memory holds the guest's secrets, so no procedure sends it. The log and the imp's view give the ID
  of the files.
- A capture always takes the disk too. It is a clone that copies nothing, and it keeps its old
  blocks until the next one replaces it.

## What it adds to shared answers

| Member         | What it gives                                                                                                                                            |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `impFields`    | `agentSilentSince`, once the silence has been reported. `keptMemory`, the ID of the kept files: one `listFiles({ kind: 'watchdog' })` for the whole list |
| `listWarnings` | `HOST_NEEDS_REBOOT`, while the core holds an imp for a host fault                                                                                        |
| `listGauges`   | `imp.host.reboot_needed`, 1 when it gives that warning and else 0, with no label                                                                         |

- The core decides which imps a fault of the host's kernel holds back, and refuses their start: see
  [life](../core/life.md). This feature only tells the operator.
- Read `hasHostFaultHold` even when the boot ID is null. Fill the set of held imps in `afterImps`
  from `listImps('all')`, and keep it right with `followImps('all')`.
- The warning says: "The host's kernel failed under 2 imps, which can't start until it reboots. Put
  the other imps to sleep, and reboot the host." It names no imp.
- The core migrates [the hold and its boot ID](../core/the-imp.md#the-status-of-an-imp) together.
  This feature has no migration.

## What an agent can read and do

| It reads                                    | It means                         | It does                                                                                |
| ------------------------------------------- | -------------------------------- | -------------------------------------------------------------------------------------- |
| `agentSilentSince` on an imp                | the guest hangs, or is very busy | reads the CPU figures of the imp first, then `imps.stop` with `force` and `imps.start` |
| `coldBoots` with the cause `watchdog`       | it was restarted                 | starts its work again                                                                  |
| three such boots in an hour                 | a restart doesn't help           | rolls the imp back to a checkpoint, or looks into its memory                           |
| `HOST_NEEDS_REBOOT` on a start or in health | the host's kernel failed         | asks the operator for a reboot, or moves the other imps away first                     |

The warning in the log names the imp by ID, the seconds of silence and the action that follows.

## What can arrive in the middle

| Event                               | Outcome                                                                                                                            |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| impd is killed during the restart   | the core goes on with the restart, as [life](../core/life.md#the-kinds-of-work) says: it finishes the stop and boots the imp again |
| impd restarts                       | silences and the count of restarts begin again, so three more may follow                                                           |
| the guest answers during the check  | nothing is restarted, and the log says "the agent answers again" if it was reported                                                |
| somebody takes the imp              | `BUSY`, and the silence counts from 0                                                                                              |
| the memory for the start is refused | the imp is stopped, and the log has the refusal. The next use starts it                                                            |
| the disk is full                    | no memory is kept, and the restart goes on                                                                                         |
| a removal                           | it waits for the turn, and the kept files go after it                                                                              |

## Today's behaviour

| Behaviour                                         | Here                                           | Held by, in `create-imp-watchdog.test.ts` and `agent-watchdog.test.ts`                 |
| ------------------------------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------- |
| two pings, the second with the imp held           | kept                                           | "it keeps the VM under restart when the agent answers again under the lock"            |
| it leaves a VM alone that replaced the silent one | kept                                           | "it leaves alone under restart a VM that a sleep and a wake replaced during the ping"  |
| three restarts an hour, each after a longer wait  | kept                                           | "it backs off restarts, then stops at three an hour"                                   |
| a restart that finds the imp busy tries again     | changed: the silence counts from 0 first       | "it tries a restart another operation held off again at the next look", changed        |
| the memory goes with the imp                      | kept                                           | "it removes the watchdog slot with a destroyed imp"                                    |
| the memory is in a folder beside the imp          | changed: saved files, with a clone of the disk | "it writes the memory to the owner-only watchdog slot under snapshot, then boots cold" |

## Builder decides

- how the background check is run and limited, and the wording of the log lines

## Done when

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`.

- [ ] "it reports a silent guest once, after a longer ping"
- [ ] "it starts to count again for an imp that somebody held"
- [ ] "it restarts a guest as soon as its wait is over"
- [ ] "it restarts a guest cold and records why", with an open use and a lease on the imp
- [x] The imp restarts though its memory could not be kept:
      `it boots the imp cold with no slot under snapshot when the disk has no room` in
      `imp-ops/watchdog/create-imp-watchdog.test.ts`
- [ ] "it keeps one memory for each imp, and none for a removed one", also when impd was killed
      right after the removal
- [ ] "it warns while a kernel fault holds an imp back, and not after a reboot", with the gauge
- [ ] End to end on real Firecracker: a guest whose agent was stopped comes back under `restart`.
