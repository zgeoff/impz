# Terminals that outlive a connection, and their logs

Which sessions does an imp have, also while it sleeps, and where does their output go?

A named session lives in the guest, so it goes on when its client leaves or impd stops.
[Programs](../services/programs.md) starts one and attaches to it. This feature lists sessions, ends
them, and copies the output of those started with a log to the host, where it can be read while the
imp sleeps or after it stopped.

```ts
export interface SessionsDeps {
  readonly openTables: OpenTables;
  readonly transact: Core['transact'];
  readonly writeImp: Imps['writeImp'];
  readonly readImp: Imps['readImp'];
  readonly followImps: Imps['followImps'];
  readonly followOpened: (listener: (imp: Imp, opened: OpenedSession) => void) => void;
  readonly withRoom: Files['withRoom'];
  readonly now: () => number;
  readonly log: Log;
  readonly limits: SessionLogLimits;

  // a use that keeps no imp awake; dial is null while the guest can't be asked
  readonly lookAtGuest: (imp: Imp) => Promise<GuestLook>;

  // counts as an exec, and wakes the imp
  readonly openGuest: (call: Call, reference: string) => Promise<OpenedGuest | Refused>;

  // The guest agent's protocol, from the drivers. The list has 1 s, the others 10 s to answer, and
  // then they throw. NOT_FOUND: no session of that name. askSessions gives null for an agent that
  // lists none.
  readonly askSessions: (dial: GuestDial) => Promise<readonly SessionInfo[] | null>;
  readonly endSession: (dial: GuestDial, name: string) => Promise<Refused | null>;
  readonly openTap: (
    dial: GuestDial,
    session: string,
    from?: LogPlace,
  ) => Promise<SessionTap | Refused>;

  // append-only files on the host, outside every disk
  readonly store: LogStore;
  // …the clock's timers, a queue for each imp, the names of signals, and the form of a saved list
}

// as the guest reports it
export type SessionInfo = {
  readonly name: string;
  readonly state: 'running' | 'exited';
  readonly attached: boolean;

  // one run of that name; '' from an agent that has none
  readonly executionGeneration: string;
  readonly bootId: string;
  readonly end: number;
  readonly log: boolean;
  // …existing fields: pid, argv, cols, rows, startedAt, exit, continuity
};

export interface LogPlace {
  readonly executionGeneration: string;
  readonly offset: number;
}

// a copy of the output that takes the terminal from nobody
export interface SessionTap {
  // the generation and the offset it starts at, which is past the place that was asked for when the
  // guest no longer had the bytes between
  readonly output: SessionOutput | null;
  readonly events: () => AsyncGenerator<TapEvent>;
  readonly close: () => void;
}
```

It declares `procedures`, `beforeStop`, `afterImps`, one loop, `impFields` and `open`. Guest
activity gets its [`follow`](../../../services/daemon/src/services/guest-activity/DESIGN.md) from
the feature list. The closing that `open` returns ends each tap and writes how far each log got.

## Listing never wakes

```ts
interface Listed {
  readonly sessions: readonly Session[];

  // now           the guest said so, or the imp has no guest
  // earlier       the last answer of a guest that is busy or slow, or what the sleep saved
  // unknown       nobody asked before it slept
  readonly seen: 'now' | 'earlier' | 'unknown';
}
```

1. Open the guest with `countAs: null` and `mode: 'now'`, and ask it. Its answer is `now`, and the
   feature notes it, as after each look at the guest. After a refusal, a throw or no answer in time,
   go on to step 2.
2. In one transaction, read the imp and run the caller's check. No imp, or one with
   `claim.isHidden`, is `NOT_FOUND`. When the check refuses, the caller gets that refusal.
3. For a running imp, answer with the last list seen from its `vmID`, as `earlier`, or `unknown`
   without one.
4. For a sleeping imp, answer with its `saved_sessions` row, as `earlier`, when `run` still matches,
   else `unknown`. An imp in any other state has no sessions, and that is `now`.

On an imp's view, `impFields` gives `sessions`: how many this function would list without asking the
guest. It is left out for `unknown`.

## Hard case: a sleep that saves the list

The feature has to ask for the list while the guest runs, and must store it only if the imp then
sleeps. `beforeStop` does both.

```ts
interface SessionTables {
  readonly own: Record<never, never>;
  readonly perImp: {
    // one row for each imp
    readonly saved_sessions: {
      readonly impID: ImpID;
      readonly run: string;
      readonly sessions: readonly Session[];
    };
    // one row for each imp: the folder of its logs on this host
    readonly session_log_folders: { readonly impID: ImpID; readonly folder: string };
  };
}

const tables = deps.openTables<SessionTables>({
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

    const sessions = await deps.askSessions(stop.guest.dial).catch(() => null);

    if (sessions === null) {
      return null; // a silent guest must not refuse a stop
    }

    await catchUp(imp, stop.guest, sessions, signal);

    return stop.to === 'sleeping'
      ? async (trx, slept) => {
          await tables.putFor(trx, slept, 'saved_sessions', {
            run: readRun(slept),
            sessions: sessions.map((each) => ({ ...each, attached: false })),
          });
        }
      : null;
  },
};
```

Another feature may still refuse the sleep. Then no row is written, and what `catchUp` copied is
output that the log would have got anyway. A sleep that ends without this row leaves the old one,
and `run` shows that it is old. `catchUp` stops when the signal aborts. The log then goes on after
the next wake, with a gap if the guest's buffer has moved on.

## Logs

A log belongs to one generation. It is a folder of segments, and one file that says how far they
count.

```ts
export interface SessionLogLimits {
  readonly generationMaxBytes: number; // 16 MiB
  readonly impMaxBytes: number; // 64 MiB
  readonly impMaxLive: number; // 8 for an imp
  readonly maxAgeMs: number; // 7 days after the log ended
}

export interface LogStore {
  readonly createLog: (
    options: GenerationLogOptions,
    identity: GenerationIdentity,
  ) => Promise<GenerationLog>;

  // cuts the log back to its count
  readonly loadLog: (options: GenerationLogOptions, meta: GenerationMeta) => Promise<GenerationLog>;
  readonly readImpMetas: (folder: string, readLive: LiveMetaReader) => GenerationMeta[];

  // at most 1 MiB; a gap before the bytes is named with its size
  readonly readRange: (
    folder: string,
    readLive: LiveMetaReader,
    range: LogRange,
  ) => Promise<LogRead | Refused>;
  readonly removeLog: (folder: string, generation: string) => void;

  // the mark of a removed log, so the same generation never gets a log again
  readonly writeTombstone: (folder: string, generation: string) => void;
  // …the folders: their paths, the one an older impd left, and those without a row
}

export interface GenerationLog {
  readonly readMeta: () => GenerationMeta;

  // a refusal when the host has no room for the bytes
  readonly append: (bytes: Uint8Array) => Promise<Refused | null>;
  readonly skipTo: (offset: number) => void;
  readonly removeOldestSegment: () => Promise<boolean>;
  readonly finish: (end: GenerationEnd) => Promise<void>;
  readonly stop: (why: 'disk_full' | 'imp_limit') => Promise<void>;
  readonly commit: () => Promise<void>;
  readonly abandon: () => void;
}
```

- The store knows files and nothing else. Which log is open, and for which life of an imp, stays in
  the feature, because the limits, an end and a destroy all turn on it. So a read gets the counts of
  the open logs through `readLive`: the file on disk is up to a second behind them.
- A segment is on disk before the count includes it, so a cut leaves bytes to drop and never a gap
  that looks whole.
- Only a session with `log: true` and a generation gets a log. `followOpened` reports a session as a
  program opens it, with its generation, and the feature taps it at once. The look at each running
  guest every 2 seconds starts any log that is missing.
- Copying dials the guest that the look or the program already found, and taps the session from the
  log's last byte. It holds no use, so it never keeps the imp awake.
- A log ends when its session does, or when the imp is `stopped`, in `error` or gone. A sleep
  doesn't end it.
- Each segment is written inside `files.withRoom`. When there is no room, copying stops with
  `stopped: 'disk_full'`. The log stays open until its session or its imp ends it.
- When an imp's logs reach `impMaxBytes`, its oldest ended log is removed first. When all are open,
  the one that would grow stops with `stopped: 'imp_limit'`. A session past `impMaxLive` gets no
  log, and impd's log says so.
- The name, generation and boot ID come from the guest, so each is checked before it is used in a
  file name.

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

| Procedure            | Needs  | Answers                                                                     |
| -------------------- | ------ | --------------------------------------------------------------------------- |
| `sessions.list`      | `read` | the `sessions` of that answer; none for `unknown`                           |
| `sessions.kill`      | `exec` | when the session has ended; `NOT_FOUND` for one that isn't there            |
| `sessions.logs`      | `read` | each log as today: its state, offsets, bytes, exit code, and why it stopped |
| `sessions.readLog`   | `exec` | bytes from an offset, and the gap before them; each read has an audit row   |
| `sessions.removeLog` | `exec` | how many it removed; a removed log never comes back while its session runs  |

`sessions.kill` opens the guest with `countAs: 'exec'` and `mode: 'wake'`, so it wakes a sleeping
imp. The calls on logs run the caller's check, wake nothing and answer in every state of the imp.

An agent that finds a log cut short reads `sessions.logs`: `stopped` names a limit or a full disk,
and `complete: false` says that the last output was never copied.

## What can arrive in the middle

| Event                                 | Outcome                                                                              |
| ------------------------------------- | ------------------------------------------------------------------------------------ |
| impd is killed                        | the sessions run on; each log goes on from its last counted byte                     |
| the host reboots, or the guest dies   | the sessions are gone; the logs end with what was copied                             |
| a kill between the hook and the sleep | the hook runs again, or gets no guest, and the list is `unknown` until the next wake |
| a shutdown                            | the hook runs after the listeners closed, so the last output is saved                |
| the imp is destroyed                  | the rows go with it, and the folder within 60 s                                      |
| the imp is claimed                    | no new log starts, because its row can't be written                                  |
| a full disk                           | the log stops with `disk_full`; the session runs on                                  |

## Today's behaviour

| Behaviour                                          | Here                                                   | Test                                                       |
| -------------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------- |
| a list of a sleeping imp wakes nothing             | kept                                                   | "it lists a sleeping imp’s sessions without a wake"        |
| a kill wakes the imp                               | kept                                                   | "it wakes a sleeping imp for a kill, and ends the session" |
| a removed log stays removed                        | kept                                                   | "it never taps a deleted live log again"                   |
| a log goes on after a restart of impd              | kept                                                   | "it taps a live log on from its end after impd restarts"   |
| `sessions.list` answers a list of sessions         | kept                                                   | `journey-sessions.test.ts`                                 |
| the list goes along with the memory of a warm move | changed: `unknown` until the imp wakes on the new host | the builder writes one                                     |

## Builder decides

- the size of a segment, and how often the count is written
- how existing log folders get their rows

## Designer's calls

- The saved list stays on its host. Turned down: a part of the imp's copy, which would report a lost
  list on each fork.
- A log taps its session, and doesn't open it through programs. An attach there would take the
  terminal from the person who has it, and would count as a use.

## Done when

Each line names the test that proves it. The tests are in
[create-sessions.test.ts](../../../services/daemon/src/features/sessions/create-sessions.test.ts),
[session-log-service.test.ts](../../../services/daemon/src/features/sessions/logs/session-log-service.test.ts)
and
[create-generation-log.test.ts](../../../services/daemon/src/drivers/session-logs/create-generation-log.test.ts).

- [x] No list is saved when another feature refuses the sleep:
      `it saves no list when another feature refuses the sleep`
- [x] The list of an earlier sleep is never shown:
      `it keeps observations within their VM when a same-clock sleeper is $reply`
- [x] A slow guest gets the list that was seen last:
      `it lists what it saw last while the guest gives no answer`
- [x] A hidden imp is `NOT_FOUND`:
      `it answers NOT_FOUND for the sessions and logs of an imp that a claim hides`
- [x] A silent guest can stop: `it lets a $call finish while the guest gives no answer`
- [x] The last output is saved before a stop:
      `it saves the last output before a $call and reads it without a wake`
- [x] A session that ended before the next look gets a log:
      `it starts a log for a session that ended before the next look at its guest`
- [x] Work from before a move writes nothing into the logs of an imp that came home with the same
      ID: `it writes nothing for work from before a destroy once the imp is moved home`
- [x] A log goes on from its last counted byte after a kill at each write:
      `it goes on from its last counted byte after a kill at each write, part %i of 4` and
      `it taps a live log on from its end after impd restarts`
- [x] A log keeps no imp awake, and takes the terminal from nobody:
      `it leaves the terminal to its viewer and lets the imp sleep while a log is live`
- [x] A log ends when the disk is full or its imp is at its limit, and `stopped` names which. impd
      says when the cap on live logs keeps a new one from starting:
      `it stops the log for $cause and closes its tap`,
      `it stops the growing log at the imp limit while a newer log is idle`,
      `it logs at most its cap of generations for a forged agent that lists many` and
      `it says at most once a minute that an imp has its cap of live logs`
