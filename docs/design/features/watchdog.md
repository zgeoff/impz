# A guest that stopped answering, and a host kernel that broke

What does impd do when a guest runs and no longer answers, and when the host's kernel has failed
under one?

A guest can hang with its VM still running. Nothing else notices, because the row says `running` and
that is true. After 60 seconds of silence this feature reports the imp, and restarts it when the
operator chose that. This page is a sketch.

## What the operator chooses

| Action     | After 60 s of silence that a longer ping confirms                            |
| ---------- | ---------------------------------------------------------------------------- |
| `report`   | one warning in the log, and `agentSilentSince` on the imp. The default       |
| `restart`  | the same, and a cold start                                                   |
| `snapshot` | the same, and the guest's memory is kept before the cold start, to look into |

At most three restarts in an hour for one imp: the second waits 60 seconds after the first, and the
third 120 after the second. After that it only reports.

## The code

It follows [guest activity](../services/guest-activity.md), before idle sleep in the list.

```ts
export interface WatchdogNeeds {
  readonly imps: Pick<Imps, 'openGuest' | 'tryWithImp' | 'followImps' | 'readImp'>;
  readonly files: Pick<Files, 'listFiles' | 'dropFiles'>;
  readonly holds: { readonly buildHolder: (key: string) => Holder };
  readonly transact: Core['transact'];
  readonly nowMs: () => number;
  readonly probe: (dial: Guest['dial'], limitMs: number) => Promise<boolean>; // the agent's ping
  readonly silentAfterMs: number;
  readonly action: 'report' | 'restart' | 'snapshot';
}

export interface Watchdog extends Feature {
  readonly follow: FollowGuest;

  // for the imps API; null until the silence has been reported
  readonly readSilentSince: (imp: Imp) => number | null;
}
```

```ts
const follow: FollowGuest = async (imp, seen) => {
  if (seen.kind !== 'silent') {
    silences.delete(imp.id); // it answered, or somebody has it: start again

    return;
  }

  const silence = keepSilence(imp, needs.nowMs()); // starts again for another VM

  if (needs.nowMs() - silence.sinceMs >= needs.silentAfterMs && !silence.isChecked) {
    checkInBackground(imp, silence); // one at a time for each imp; the look goes on
  }
};

const check = async (imp: Imp, silence: Silence) => {
  const ask = { id: imp.id, by: 'impd' } as const;
  const guest = await needs.imps.openGuest(ask, { countAs: null, mode: 'now' });

  if (isRefused(guest)) {
    return;
  }

  try {
    if (guest.vmID !== imp.vmID || (await needs.probe(guest.dial, 5000))) {
      silences.delete(imp.id);

      return;
    }

    reportOnce(imp, silence);

    if (needs.action === 'report' || !mayRestart(imp.id)) {
      return;
    }

    await needs.imps.tryWithImp(ask, async (held) => {
      if (held.imp.vmID !== guest.vmID || (await needs.probe(guest.dial, 1000))) {
        return null; // another VM, or it answers again
      }

      if (needs.action === 'snapshot') {
        await keepMemory(held); // a failure is logged, and the restart goes on
      }

      return logStart(imp, await held.start({ cold: 'watchdog' }));
    });
  } finally {
    guest.end();
  }
};
```

- It opens the guest before it takes the turn, because `now` answers `BUSY` to whoever has it.
- It ignores uses and leases: a guest that hangs serves neither. The cold start is a `restart`, so
  the imp keeps its [leases](./leases.md).
- `watchdog` is the cause in the imp's `coldBoots`, so a client whose session ended can say why.
- A claimed imp is `skipped`, so no restart breaks a move or an image build.
- A dead VM isn't silence. Guest activity repairs its row, and nobody is told.

## Keeping the memory

```ts
const keepMemory = async (held: Held) => {
  const holder = needs.holds.buildHolder(held.imp.id);
  const before = await needs.files.listFiles({ holder });
  const kept = await held.capture({
    kind: 'watchdog',
    hold: { holder },
    disk: 'best-effort', // the guest can't sync, so there is nothing to wait for
    hasMemory: true,
  });

  if (isRefused(kept)) {
    return logNotKept(held.imp, kept); // such as DISK_FULL
  }

  await needs.transact(async (trx) => {
    for (const old of before) {
      await needs.files.dropFiles(trx, { holder }, old.id);
    }
  });

  logKept(held.imp, kept.files.id);
};
```

- One is kept for each imp, the newest. It goes when the imp goes: a follower of imps drops the
  hold, and a full pass in `afterImps` drops those whose imp is no longer there.
- Nothing wakes from it. Only impd's own user can read the files, on the host.
- Memory holds the guest's secrets, so no procedure sends it. The log and `imps.explain` give the ID
  of the files.

## When the host's kernel breaks

A fault in the host's kernel can kill a VM's process and leave its disk in an unknown state of use.
Starting a new VM on that disk could damage it. So an imp that lost its VM to such a fault doesn't
start until the host has rebooted.

```ts
export interface KernelFaultNeeds {
  // reads the kernel's flag and its log. null: no fault since impd first looked.
  readonly readFault: () => {
    readonly bootID: string; // of the host
    readonly vmIDs: readonly string[] | 'unknown'; // whose threads it killed
  } | null;
}

const beforeStart: Hooks['beforeStart'] = async (imp) => {
  const held = await readHeldRow(imp.id); // stored when the VM was lost

  return held !== null && held.bootID === readHostBootID()
    ? buildRefused('HOST_NEEDS_REBOOT', 'the host kernel failed under this imp; reboot the host')
    : null;
};
```

- The follower of imps stores a row when a VM is lost, with no stop that was asked for, and the
  fault names that VM. With `unknown`, each imp that loses its VM after the fault gets a row.
- The table is `kernel_faults`, an `own` table marked `'outlives'`, so a claimed imp gets its row
  too. It takes the place of the two `oops` columns of the imp. A row from another boot of the host
  means nothing, and the start of impd removes it.
- When the flag can't be read, the rows stay.
- `readFault` looks every 5 seconds, because a thread's owner can be found only while the VM lives.
- Host info and the health answer say `HOST_NEEDS_REBOOT`, through a section that this feature gives
  to [host upkeep](./host-upkeep.md). Other imps run on, and an imp that was hit can still be
  removed.

## What an agent can read and do

| It reads                                    | It means                         | It does                                                                                |
| ------------------------------------------- | -------------------------------- | -------------------------------------------------------------------------------------- |
| `agentSilentSince` on an imp                | the guest hangs, or is very busy | reads the CPU figures of the imp first, then `imps.stop` with `force` and `imps.start` |
| `coldBoots` with the cause `watchdog`       | it was restarted                 | starts its work again                                                                  |
| three such boots in an hour                 | a restart doesn't help           | rolls the imp back to a checkpoint, or looks into its memory                           |
| `HOST_NEEDS_REBOOT` on a start or in health | the host's kernel failed         | asks the operator for a reboot, or moves the other imps away first                     |

The warning in the log names the imp by ID, the seconds of silence and the action that follows.

## What can arrive in the middle

| Event                               | Outcome                                                                                     |
| ----------------------------------- | ------------------------------------------------------------------------------------------- |
| impd is killed during the restart   | the core finishes the stop. The boot that was cut ends in `error` or is run by the next use |
| impd restarts                       | silences and the count of restarts begin again, so three more may follow                    |
| the guest answers during the check  | nothing is restarted, and the log says so if it was reported                                |
| somebody takes the imp              | `BUSY`; the next look tries again                                                           |
| the memory for the start is refused | the imp is stopped, and the log has the refusal. The next use starts it                     |
| the disk is full                    | no memory is kept, and the restart goes on                                                  |
| a removal                           | it waits for the turn, and the kept files go after it                                       |

## Where it strains

- **A capture always takes the disk.** The memory is all that anyone reads here. The disk is a clone
  that copies nothing, and it keeps its old blocks until the next one replaces it. A capture without
  a disk would be a second shape of saved files for this one user, so the design does without.
- **The rule about the kernel stands outside the core** although it guards a disk. `beforeStart` is
  enough, since no VM boots without it.

## Today's behaviour

| Behaviour                                         | Here                                           | Held by, in `create-imp-watchdog.test.ts` and `agent-watchdog.test.ts`                 |
| ------------------------------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------- |
| two pings, the second with the imp held           | kept                                           | "it keeps the VM under restart when the agent answers again under the lock"            |
| it leaves a VM alone that replaced the silent one | kept                                           | "it leaves alone under restart a VM that a sleep and a wake replaced during the ping"  |
| three restarts an hour, each after a longer wait  | kept                                           | "it backs off restarts, then stops at three an hour"                                   |
| the memory goes with the imp                      | kept                                           | "it removes the watchdog slot with a destroyed imp"                                    |
| the memory is in a folder beside the imp          | changed: saved files, with a clone of the disk | "it writes the memory to the owner-only watchdog slot under snapshot, then boots cold" |
| leases outlast the restart                        | kept                                           | the [leases](./leases.md) page                                                         |
| an imp hit by a kernel fault stays off its disk   | kept, in a hook                                | `kernel-oops-watch.test.ts`, `check-liveness.test.ts`                                  |

## Builder decides

- how the background check is run and limited, and the wording of the log lines
- whether the kernel's half is a folder of its own; it shares nothing with the other half

## Done when

- [ ] "it reports a silent guest once, after a longer ping"
- [ ] "it starts to count again for an imp that somebody held"
- [ ] "it restarts a guest cold and records why", with an open use and a lease on the imp
- [ ] "it restarts though the memory could not be kept"
- [ ] "it keeps one memory for each imp, and none for a removed one", also when impd was killed
      right after the removal
- [ ] "it refuses to start an imp whose VM a kernel fault killed, until the host has rebooted"
- [ ] End to end on real Firecracker: a guest whose agent was stopped comes back under `restart`.
