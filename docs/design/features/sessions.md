# Terminals that outlive a connection, and their logs

Which sessions does an imp have, also while it sleeps, and where does their output go?

A named session lives in the guest, so it goes on when its client or impd goes.
[Programs](../services/programs.md) starts one and attaches to it. This feature lists sessions, ends
them, and copies the output of those started with a log to the host, where it can be read while the
imp sleeps or after it stopped. It is a sketch that tests the core.

## Listing never wakes

```ts
export interface SessionNeeds {
  readonly imps: Pick<Imps, 'openGuest' | 'readImp' | 'writeImp' | 'followImps' | 'listImps'>;
  readonly files: Pick<Files, 'withRoom'>;
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;

  // the guest agent's protocol, from the drivers; 1 s each, then it throws
  readonly askSessions: (dial: Guest['dial']) => Promise<readonly Session[]>;
  readonly endSession: (dial: Guest['dial'], name: string) => Promise<Refused | null>;

  // append-only files on the host, outside every disk
  readonly logStore: LogStore;
}

export type Session = {
  readonly name: string;
  readonly generation: string; // one run of that name
  readonly isAttached: boolean;
  readonly endOffset: number;
  readonly isLogged: boolean;
};

export interface SessionList {
  readonly sessions: readonly Session[];

  // now           the guest said so, or the imp has no guest
  // earlier       the last answer of a guest that is busy, or what the sleep saved
  // unknown       nobody asked before it slept
  readonly seen: 'now' | 'earlier' | 'unknown';
}
```

```ts
const listSessions = async (id: ImpID, by: Check): Promise<SessionList | Refused> => {
  const guest = await needs.imps.openGuest({ id, by }, { countAs: null, mode: 'now' });

  if (!isRefused(guest)) {
    try {
      const sessions = await needs.askSessions(guest.dial);
      noteSessions(guest, sessions); // the same step as after each look at the guest

      return { sessions, seen: 'now' };
    } finally {
      guest.end();
    }
  }

  // asleep, busy or refused: the check decides again before anything is told
  return needs.transact<SessionList>(async (trx) => {
    const imp = await needs.imps.readImp(id, trx);

    if (imp === null) {
      return buildRefused('NOT_FOUND', 'no such imp');
    }

    const refused = await by(trx, imp);

    if (refused !== null) {
      return refused;
    }

    if (imp.state === 'running') {
      const last = lastSeen.get(imp.vmID ?? '');

      return { sessions: last ?? [], seen: last === undefined ? 'unknown' : 'earlier' };
    }

    if (imp.state !== 'sleeping') {
      return { sessions: [], seen: 'now' };
    }

    const [saved] = await tables.select(trx).from('saved_sessions').where('impID', '=', id).list();

    return saved?.run === readRun(imp)
      ? { sessions: saved.sessions, seen: 'earlier' }
      : { sessions: [], seen: 'unknown' };
  });
};
```

`sessions.kill` opens the guest with `countAs: 'exec'` and `mode: 'wake'`, so it wakes a sleeping
imp and ends the session.

## Hard case: a sleep that saves the list

The list has to be asked for while the guest runs, and must be stored only if the imp then sleeps.
`beforeStop` does both.

```ts
interface SessionTables {
  readonly own: Record<never, never>;
  readonly perImp: {
    readonly saved_sessions: {
      readonly impID: ImpID;
      readonly run: string;
      readonly sessions: readonly Session[];
    };
    // the folder of this imp's logs on this host
    readonly session_log_folders: { readonly impID: ImpID; readonly folder: string };
  };
}

const tables = needs.openTables<SessionTables>({
  feature: 'sessions',
  own: {},
  perImp: { saved_sessions: 'stays', session_log_folders: 'stays' },
});

// changes with every wake and every cold boot, so an old list never passes for a new one
const readRun = (imp: Imp) => `${imp.wakes}/${imp.coldBoots.at(-1)?.bootID ?? ''}`;

const hooks: Hooks = {
  beforeStop: async (imp, stop, signal) => {
    if (stop.guest === null) {
      return null;
    }

    const sessions = await needs.askSessions(stop.guest.dial).catch(() => null);

    if (sessions === null) {
      return null; // a silent guest must not refuse a stop
    }

    await catchUp(imp, stop.guest, sessions, signal);

    return stop.to === 'sleeping'
      ? async (trx, slept) => {
          await tables.putFor(trx, slept, 'saved_sessions', {
            run: readRun(slept),
            sessions: sessions.map((each) => ({ ...each, isAttached: false })),
          });
        }
      : null;
  },
};
```

Another feature may still refuse the sleep. Then no row is written, and what `catchUp` copied is
output that the log would have got anyway. A sleep that ends without this row leaves the old one,
and `run` tells the two apart.

## Logs

- A log is a folder of segments and one file that counts them, for each generation. A segment is on
  disk before the count includes it, so a cut leaves bytes to drop and never a gap that looks whole.
- A log starts in one of two ways: `onSessionOpened` of [programs](../services/programs.md), which
  tells of a session at once, and the [look at each running guest](../services/guest-activity.md)
  every 2 seconds, which starts any that is missing.
- Copying opens the guest with `countAs: null`, so a log keeps no imp awake.
- A log goes on after a sleep, from its last byte. When the guest's buffer has moved past it, the
  log records a gap with its size.
- A log ends when its session does, or when the imp is `stopped`, in `error` or gone.
- Each segment is written inside `files.withRoom`. When there is no room, that log ends and says so,
  and is never started again.
- The name, generation and boot ID come from the guest, so each is checked before it names a file.

The limits are 16 MiB for a log, 64 MiB and 8 open logs for an imp, and 7 days after a log ended. At
the limit of an imp, its oldest ended log goes first. All four are settings.

### An imp that comes back

An imp may move away and come home with the same ID, while late work still writes for the old one.
So the folder has a random name, and `session_log_folders` holds it. The row goes with the imp. Late
work then writes into a folder that no row names, and the loop removes it.

## Background work

| What                | When                       | Does                                                                                  |
| ------------------- | -------------------------- | ------------------------------------------------------------------------------------- |
| `follow`            | after each look at a guest | notes the sessions, starts missing logs, drops the last list of a silent guest        |
| `followImps('all')` | after each change          | ends the logs of an imp that left `running` for anything but sleep; forgets a gone VM |
| `afterImps`         | at the start               | cuts each open log back to its count, and ends those of imps that don't run or sleep  |
| a loop, every 60 s  |                            | retries an end that wasn't stored, removes old logs and folders without a row         |

It follows all imps, since a log must also end for an imp that a move has hidden.

## Procedures

| Procedure            | Needs  | Answers                                                              |
| -------------------- | ------ | -------------------------------------------------------------------- |
| `sessions.list`      | `read` | `SessionList`                                                        |
| `sessions.kill`      | `exec` | when the session has ended                                           |
| `sessions.logs`      | `read` | each log with its size, its gaps, its exit code, and why it ended    |
| `sessions.readLog`   | `exec` | bytes from an offset                                                 |
| `sessions.removeLog` | `exec` | at once; a removed log never comes back, even while its session runs |

An agent that finds a log cut short reads the reason in `sessions.logs`: `exited`, `imp stopped`,
`no room`, `too many logs` or `lost`.

## What can arrive in the middle

| Event                                 | Outcome                                                                              |
| ------------------------------------- | ------------------------------------------------------------------------------------ |
| impd is killed                        | the sessions run on; each log goes on from its last counted byte                     |
| the host reboots, or the guest dies   | the sessions are gone; the logs end with what was copied                             |
| a kill between the hook and the sleep | the hook runs again, or gets no guest, and the list is `unknown` until the next wake |
| a shutdown                            | the hook runs after the listeners closed, so the last output is saved                |
| the imp is destroyed                  | the rows go with it, and the folder within 60 s                                      |
| the imp is claimed                    | no new log starts, because its row can't be written                                  |
| a full disk                           | the log ends with `no room`; the session runs on                                     |

## Today's behaviour

| Behaviour                                          | Here                                                   | Test                                                        |
| -------------------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------- |
| a list of a sleeping imp wakes nothing             | kept                                                   | "it lists a sleeping imp’s sessions without a wake"         |
| a kill wakes the imp                               | kept                                                   | "it wakes a sleeping imp for a kill, and ends the session"  |
| a removed log stays removed                        | kept                                                   | "it never taps a deleted live log again"                    |
| a log goes on after a restart of impd              | kept                                                   | "it taps a live log on from its end after impd restarts"    |
| a list that nobody knows reads as empty            | changed: it says `unknown`                             | the builder writes "it says that nobody knows the sessions" |
| the list goes along with the memory of a warm move | changed: `unknown` until the imp wakes on the new host | the builder writes one                                      |

## Where it strains

- **Files outside the core.** Logs are neither a disk nor saved files, so the core can't clean them.
  The folder's row and the loop do it.
- **`beforeStop` has 10 seconds** for all that is left of the output. `catchUp` stops when the
  signal aborts, and the log shows a gap if the guest never runs again.

## Builder decides

- the size of a segment, and how often the count is written
- how existing log folders get their rows

## Designer's calls

- The saved list stays on its host. Turned down: a part of the imp's copy, which would report a lost
  list on each fork.

## Done when

- [ ] "it saves no list when another feature refuses the sleep"
- [ ] "it never shows the list of an earlier sleep"
- [ ] "it lets a silent guest stop"
- [ ] "it saves the last output before a stop"
- [ ] "it writes nothing into the logs of an imp that came home with the same ID"
- [ ] "it goes on from the last counted byte after a kill at each write"
- [ ] "it keeps no imp awake for a log"
