# Programs a guest keeps running, and their addresses

How does a service in a guest get an address on the host, when the two are stored in different
places?

A service is a program that the guest agent starts and keeps up. Its definition lives in the guest.
Its address, such as `api--web`, lives in the imp's row, so a request finds it while the imp sleeps
and a guest can't take a name by itself. This feature keeps the two in step.

```ts
export interface GuestServiceDeps {
  readonly imps: Pick<Imps, 'openGuest' | 'readImp' | 'writeImp' | 'followImps'>;
  readonly access: Pick<Access, 'checkImp' | 'decideImp'>;
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;
  readonly log: Log;

  // ends each follow of a log when impd stops
  readonly stopping: Stop;

  readonly guest: ServiceCalls;
}

// The guest agent's protocol, from the drivers. Each has 10 s to answer, and then throws.
// NOT_FOUND: no such service. CONFLICT: there is one, and "replaces" is false.
export interface ServiceCalls {
  readonly list: (dial: Guest['dial']) => Promise<GuestServices>;
  readonly add: (
    dial: Guest['dial'],
    service: NewService,
    replaces: boolean,
  ) => Promise<Refused | null>;
  readonly remove: (dial: Guest['dial'], name: string) => Promise<Refused | null>;
  readonly restart: (dial: Guest['dial'], name: string) => Promise<Refused | null>;
  readonly logs: (dial: Guest['dial'], ask: LogAsk) => Promise<ServiceLogs | Refused>;
}

export interface GuestServices {
  readonly services: readonly Service[];

  // the user that a service without one runs as
  readonly imageUser: string;
}

// as the guest lists it: the names of its variables, never their values
export type Service = {
  readonly name: string;
  readonly argv: readonly string[];
  readonly envKeys: readonly string[];
  readonly cwd: string | null;
  readonly user: string | null;
  readonly restart: 'always' | 'on-failure' | 'never';

  // true as well when the guest can't tell
  readonly root: boolean;
  // …existing fields: state, pid, restarts, lastExit, source
};

// null: from the start of what the guest still has, less all but "lines"
export interface LogAsk {
  readonly name: string;
  readonly lines: number;
  readonly cursor: string | null;
  readonly follows: boolean;
}

export interface ServiceLogs {
  readonly chunks: AsyncIterable<{ readonly cursor: string; readonly bytes: Uint8Array }>;
  readonly close: () => void;
}
```

It declares `procedures`, `afterStart`, `beforeStop`, `afterImps` and `open`. The URLs of a service
come from the parts that give the imp its own: the [wake proxy](../services/wake-proxy.md),
[HTTPS](./https.md) and the like.

## Adding a service with an address

The address comes first, because another imp may hold it, and a refusal then wakes nothing. The add
in the guest may wake the imp, so the two can't share a turn or a transaction. A row in the same
commit as the address says that the guest hasn't answered yet.

```ts
interface ServiceTables {
  readonly own: Record<never, never>;
  readonly perImp: {
    // one row for each imp
    readonly saved_services: {
      readonly impID: ImpID;
      readonly run: string;
      readonly services: readonly Service[];
    };
    // one row for each imp and service
    readonly unsettled_addresses: {
      readonly impID: ImpID;
      readonly service: string;
      readonly formerPort: number | null;
      readonly attempt: string;
      readonly kind: 'add' | 'remove';
      readonly mayHaveSent: 0 | 1;
    };
  };
}

const tables = deps.openTables<ServiceTables>({
  feature: 'guest-services',
  own: {},
  perImp: { saved_services: 'stays', unsettled_addresses: 'stays' },
});
```

An addressed add checks `manage` and commits its provisional port with the pending row. After the
guest acknowledges preparation, impd sets `mayHaveSent` to one in a transaction before it sends the
checked mutation. The agent consumes the permission under the lock used to change the service
definition. A successful add writes the attempt ID in the same file as the definition.

- **An add without a port** changes no address, so it writes no row: it waits its turn in `inOrder`,
  settles, and asks the guest. A service that is replaced this way keeps the port that it has.
- **A removal** records the attempt and leaves the port as it is, then asks the guest, then takes
  the address away. When the guest has no such service but there is an address, the address still
  goes, and the call succeeds.
- **When the mutation gives no answer,** the call throws and the row stays. An explicit refusal
  restores the prior port.
- A new mutation settles an open row before it reserves another port. Settlement wakes the imp only
  when it needs guest evidence.

## Hard case: impd dies between the address and the guest

Recovery restores the prior port directly from SQLite while `mayHaveSent` is zero. Recovery checks
pending rows at startup, on wake and when listing a running guest's services.

When `mayHaveSent` is one, recovery asks the guest to reconcile the attempt. Under the mutation
lock, the agent revokes the permission for any mutation that has yet to start and reads the
committed definition. It waits for a mutation holding the lock to finish. Recovery drops the port
when the service is absent, keeps the new port when the definition bears the add's attempt ID, and
restores the prior port otherwise. A failed reconciliation leaves its row open. It does not prevent
recovery from checking other rows or a running guest from supplying its service list.

- `afterStart` asks the guest to reconcile only when a row is open.
- An add that is under way settles its own row. Its wake runs `afterStart`, which passes over that
  row and waits for nothing, so the wake can end.
- `settle` removes the row and writes the port in one transaction, as `impd`. It does nothing when
  the row is gone, so it is safe to repeat. The core refuses it while the imp is claimed, and the
  row waits.
- A move takes its claim before checking for open rows. It refuses the move before stopping the imp
  or offering it to the peer when any row is open.
- The portable backup manifest reads ports and pending rows from the same SQLite copy. It excludes
  the port of each service with an open row.

## Procedures

| Procedure          | Needs                                      | Opens the guest with                            |
| ------------------ | ------------------------------------------ | ----------------------------------------------- |
| `services.list`    | `read`                                     | `countAs: null`, `mode: 'wait'`                 |
| `services.add`     | `exec`; `manage` with a port or for root   | `countAs: 'exec'`, `mode: 'wake'`               |
| `services.remove`  | `exec`; `manage` for one that runs as root | the same                                        |
| `services.restart` | `exec`; `manage` for one that runs as root | the same                                        |
| `services.logs`    | `exec`                                     | the same; a follow, `countAs: null` and `'now'` |

- For a caller without `manage`, impd lists services before asking for a change. An add must use the
  image user. A missing service needs `manage` for remove or restart. With a checked call, the guest
  resolves the account under its mutation lock and refuses UID 0 or an unknown account. A restart
  checks both the loaded service and the exact definition it will launch.
- An add of a service that exists is `CONFLICT` without `replace: true`. So is one whose address an
  imp or another service has. `NAME_RESERVED` is for an address that impd keeps for itself.
- The calls that open the guest with `mode: 'wake'` declare `may: ['start']`.

### Listing

`services.list` never wakes. It gives up its wait for a busy imp after 10 seconds, with
`INVALID_STATE`. A stopped imp gets `INVALID_STATE` too. For a sleeping imp it answers what the
sleep saved, and `recorded: false` with no services when nothing was saved.

Sleep captures the guest list in its durable memory metadata. The stop hook writes the saved row
from that metadata in the sleeping transaction, including when recovery finishes the sleep. The same
`run` tells an old list from a new one. Sleep and memory-fork metadata carry environment keys alone.
A silent guest never refuses a stop. A host built without Guest services issues no service-list
probe at sleep or memory fork. It skips the Guest Services migration on a fresh database and refuses
a database already marked with that migration.

An address with no service is listed under `addressesWithoutService`. An open row marks the matching
service or address with `isUnsettled: true`. Wait for settlement before removing an address without
a service.

### Logs

- With no service named, the answer has the lines of each, with its name.
- A follow never wakes the imp, and doesn't count as use of it. When the guest goes, it says
  `sleeping` and waits for `followImps`. Once the imp runs, it says `awake` and goes on from its
  cursor. It registers before it reads the imp's state, so it misses no wake, and also looks again
  every 5 seconds.
- Each time it opens the guest, the core runs the caller's check again. A refusal ends the follow.
  So does the end of the caller's credential, at once, and the follow then closes the guest's log.
- A character that a sleep splits is still decoded whole.
- A follow ends with `restarting` when impd stops, and with an error when the imp is removed or the
  log fails to open five times in a row.

## Constraints

- Only this feature writes `servicePorts`. Forks, moves and backups carry them in the
  [imp's definition](../core/the-imp.md).
- Two adds of one service run one after the other. The address belongs to the last that succeeded.
- A service is never on the public internet, whatever the imp is.
- Service environment values are absent from host metadata, logs and lists.
- The [wake proxy](../services/wake-proxy.md) reads the ports from the imp, and calls nothing here.

## What can arrive in the middle of an add

| Event              | Before the address commits | Before the guest answers                                   | After it answers                      |
| ------------------ | -------------------------- | ---------------------------------------------------------- | ------------------------------------- |
| impd is killed     | nothing happened           | the row stays, and is settled when the guest is next heard | the same, and `keep` is decided       |
| the guest dies     | nothing                    | the add fails, and the row stays                           | the service starts with the next boot |
| the imp is stopped | nothing                    | the add fails, and the row stays                           | nothing                               |
| the imp is claimed | refused                    | the add may still land in the guest; the row waits         | the row waits                         |
| the imp is removed | refused                    | the row goes with the imp                                  | the same                              |
| the same add twice | one after the other        | one after the other                                        | `CONFLICT`, unless it replaces        |

## Today's behaviour

| Behaviour                                         | Here                           | Test                                                                               |
| ------------------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------- |
| a taken address is refused, and no service starts | kept                           | "it refuses a port whose address an imp holds, and starts no service"              |
| a refused replace keeps the old port              | kept                           | "it keeps the old port when the agent refuses a replace that names another"        |
| two adds race                                     | kept                           | "it keeps the port of the add that won when two adds of one service race"          |
| a follow waits out a sleep                        | kept                           | "it waits out a sleep in a follow without a wake, and goes on from its cursor"     |
| an exec caller can't touch a root service         | kept                           | "it refuses an exec-scope add of a service that runs as root as FORBIDDEN"         |
| a sleep saves the list                            | kept, in a row of this feature | "it lists a sleeping imp’s services as its sleep recorded them, and wakes nothing" |
| a cut add is put right                            | new                            | the builder writes "it settles an address that a kill left without a service"      |

## What holds each boundary

| Boundary                             | Held by                                            | What that can't see                       |
| ------------------------------------ | -------------------------------------------------- | ----------------------------------------- |
| one writer of `servicePorts`         | a dedicated core write port and the old-path guard | runtime-generated SQL outside typed calls |
| no hook waits in the queue of an add | a test that wakes an imp by an add                 | the core's guard doesn't know this queue  |

## Accepted risks

- A live fork is [refused with `BUSY`](./forks.md#constraints) while a service address is unsettled.

## Done when

A line gets its tick when a test proves it, and names that test. The tests are in
[create-service-api.test.ts](../../../services/daemon/src/features/guest-services/create-service-api.test.ts).

- [x] An address that a kill left without a service is settled, for a kill after each commit:
      `it settles the address of an add killed $cut` and
      `it recovers a reservation cut $moment of its dispatch mark`
- [x] A service that the guest did add before the kill keeps its address:
      `it settles the address of an add killed $cut` for a kill before the settlement commits, and
      `it reconciles a cut reply $when` for a reply that never came
- [x] The old port comes back when a replace was cut before the guest heard of it:
      `it recovers a reservation cut $moment of its dispatch mark`
- [x] For a running imp, the next list settles an add or a replacement that got no answer:
      `it reconciles a cut reply $when` and
      `it settles a replacement on list after a cut $cut application`
- [x] That list wakes nothing. For the running imp:
      `it drops the address of an absent add after a failed observation` and
      `it settles a replacement on list after a cut $cut application`. For a sleeping one, whose
      address stays unsettled until it wakes:
      `it lists a cut add of a sleeping imp as unsettled, and wakes nothing` and
      `it shows an unsettled address through a sleep without a service list after a cut $cut application`
- [x] An open row is settled before the service takes another address:
      `it settles a cut replacement before trying to take another port for the same service`
- [x] A service that is replaced without a port keeps its port:
      `it keeps an existing port when a replacement omits it`
- [x] An address that is taken wakes nothing:
      `it refuses a port whose address an imp holds, and starts no service`
- [x] An add to a sleeping imp wakes it and finishes:
      `it finishes an addressed add that wakes an imp and preserves its address on a duplicate`
- [x] An address that has no service is listed, and can be removed:
      `it takes the address away of a service that the guest no longer has`
- [x] A service whose address impd keeps for itself is refused with `NAME_RESERVED`:
      `it refuses to publish a service under the API label`
