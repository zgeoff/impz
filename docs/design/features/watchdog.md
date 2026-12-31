# Finishing the watchdog

Move [the watchdog](../../../services/daemon/src/features/watchdog/DESIGN.md) onto the core's own
calls, and add what it still lacks. Maintain current behaviour only in that `DESIGN.md`, which also
has the "Done when" list.

## What changes

| Today                                                                                | After this work                                                              |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| When somebody takes the imp between a look and the restart, the silence goes on      | The silence counts from 0                                                    |
| The memory goes to a folder beside the imp's disk                                    | It goes to saved files, with a clone of the disk, and the imp shows their ID |
| impd says that the host needs a reboot after any fault in its kernel                 | The watchdog says so, only while such a fault keeps an imp from starting     |
| `impd/build-watchdog-drivers.ts` adapts today's ping and restart                     | The feature opens the guest and starts the imp itself. Delete that file      |
| `vm/runtime/write-watchdog-snapshot.ts` writes the memory in a step of `imp.restart` | The core's capture writes it. Delete that file and the step's call to it     |

## The code

It has no table and no procedure.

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

- A silence also ends when the check finds the imp `BUSY`. The next one counts from 0.
- A restart that has to wait its 60 or 120 seconds leaves the silence open, so a later look restarts
  the imp as soon as the wait is over.
- It opens the guest before it takes the turn, because `now` answers `BUSY` to whoever has it.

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
- The log and the imp's view give the ID of the files.
- A capture always takes the disk too. It is a clone that copies nothing, and it keeps its old
  blocks until the next one replaces it.

## What it adds to shared answers

| Member         | What it gives                                                                                    |
| -------------- | ------------------------------------------------------------------------------------------------ |
| `impFields`    | `keptMemory`, the ID of the kept files: one `listFiles({ kind: 'watchdog' })` for the whole list |
| `listWarnings` | `HOST_NEEDS_REBOOT`, while the core holds an imp for a host fault                                |
| `listGauges`   | `imp.host.reboot_needed`, 1 when it gives that warning and else 0, with no label                 |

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

## What can arrive in the middle

| Event                               | Outcome                                                                                                                            |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| impd is killed during the restart   | the core goes on with the restart, as [life](../core/life.md#the-kinds-of-work) says: it finishes the stop and boots the imp again |
| somebody takes the imp              | `BUSY`, and the silence counts from 0                                                                                              |
| the memory for the start is refused | the imp is stopped, and the log has the refusal. The next use starts it                                                            |
| a removal                           | it waits for the turn, and the kept files go after it                                                                              |
