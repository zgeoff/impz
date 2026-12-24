# Programs a guest keeps running, and their addresses

How does a service in a guest get an address on the host, when the two are stored in different
places?

A service is a program that the guest agent starts and keeps up. Its definition lives in the guest.
Its address, such as `api--web`, lives in the imp's row, so a request finds it while the imp sleeps
and a guest can't take a name by itself. This feature keeps the two in step.

```ts
export interface GuestServiceNeeds {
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
      readonly digest: string | null; // of the definition being added; null for a removal
    };
  };
}

const tables = needs.openTables<ServiceTables>({
  feature: 'guest-services',
  own: {},
  perImp: { saved_services: 'stays', unsettled_addresses: 'stays' },
});
```

```ts
// "ask" checks "manage" here: an address is more than running a program
const takeAddress = (ask: Ask, service: string, port: number, digest: string) =>
  needs.transact(async (trx) => {
    const imp = await needs.imps.writeImp(trx, ask, {}); // the ports as they are in this transaction

    if (isRefused(imp)) {
      return imp;
    }

    const formerPort = imp.servicePorts[service] ?? null;
    const servicePorts = withPort(imp.servicePorts, service, port);
    const named = await needs.imps.writeImp(trx, ask, { servicePorts }); // refused when the name is taken

    if (isRefused(named)) {
      return named;
    }

    await tables.putFor(trx, named, 'unsettled_addresses', { service, formerPort, digest });

    return null;
  });

const addWithAddress = (ask: Ask, service: NewService, port: number, replaces: boolean) =>
  inOrder(ask.id, service.name, async (): Promise<Refused | null> => {
    const refused =
      (await settleBefore(ask, service.name)) ??
      (await takeAddress(ask, service.name, port, readDigest(service)));

    if (refused !== null) {
      return refused;
    }

    const guest = await needs.imps.openGuest(ask, { countAs: 'exec', mode: 'wake' });

    if (isRefused(guest)) {
      await settle(ask.id, service.name, 'put back');

      return guest;
    }

    try {
      const answer = await needs.guest.add(guest.dial, service, replaces);
      await settle(ask.id, service.name, answer === null ? 'keep' : 'put back');

      return answer;
    } finally {
      guest.end();
    }
  });
```

- **An add without a port** changes no address, so it writes no row: it waits its turn in `inOrder`,
  settles, and asks the guest. A service that is replaced this way keeps the port that it has.
- **A removal** writes a row with `digest: null` and the port left as it is, then asks the guest,
  then takes the address away. When the guest has no such service but there is an address, the
  address still goes, and the call succeeds.
- **When the guest gives no answer,** the call throws and the row stays, because nobody knows
  whether the service is there.
- **`settleBefore`** does nothing without an open row. With one, it wakes the imp and settles the
  row first, so `formerPort` is always a port that was settled.

## Hard case: impd dies between the address and the guest

The row is still there. The feature looks at it whenever it hears from the guest: in `afterStart`,
in `afterImps` for an imp that runs already, and at each `services.list`. So an add that threw on an
imp that stays awake is settled by the next list.

```ts
const settleOpen = async (id: ImpID, services: readonly Service[]) => {
  const open = await tables.select().from('unsettled_addresses').where('impID', '=', id).list();

  for (const row of open) {
    if (!isUnderWay(id, row.service)) {
      const found = services.find((each) => each.name === row.service);
      await settle(id, row.service, decideAddress(row, found));
    }
  }
};

const decideAddress = (row: { readonly digest: string | null }, found: Service | undefined) => {
  if (found === undefined) {
    return 'drop'; // no service, so no address
  }

  return row.digest === readDigest(found) ? 'keep' : 'put back';
};
```

- `afterStart` asks the guest for its list only when a row is open.
- An add that is under way settles its own row. Its wake runs `afterStart`, which passes over that
  row and waits for nothing, so the wake can end.
- `settle` removes the row and writes the port in one transaction, as `impd`. It does nothing when
  the row is gone, so it is safe to repeat. The core refuses it while the imp is claimed, and the
  row waits.

## Procedures

| Procedure          | Needs                                      | Opens the guest with                            |
| ------------------ | ------------------------------------------ | ----------------------------------------------- |
| `services.list`    | `read`                                     | `countAs: null`, `mode: 'wait'`                 |
| `services.add`     | `exec`; `manage` with a port or for root   | `countAs: 'exec'`, `mode: 'wake'`               |
| `services.remove`  | `exec`; `manage` for one that runs as root | the same                                        |
| `services.restart` | `exec`; `manage` for one that runs as root | the same                                        |
| `services.logs`    | `exec`                                     | the same; a follow, `countAs: null` and `'now'` |

- For a caller without `manage`, the feature reads the guest's list before it asks for the change.
  It answers `FORBIDDEN` when the service runs as root, or when the add names another user than
  `imageUser`. A service that isn't there counts as root for a removal or a restart.
- An add of a service that exists is `CONFLICT` without `replace: true`. So is one whose address an
  imp or another service has. `NAME_RESERVED` is for an address that impd keeps for itself.
- The calls that open the guest with `mode: 'wake'` declare `may: ['start']`.

### Listing

`services.list` never wakes. It gives up its wait for a busy imp after 10 seconds, with
`INVALID_STATE`. A stopped imp gets `INVALID_STATE` too. For a sleeping imp it answers what the
sleep saved, and `recorded: false` with no services when nothing was saved.

`beforeStop` asks the guest for the list, and returns the row to store, as
[sessions](./sessions.md#hard-case-a-sleep-that-saves-the-list) does. The same `run` tells an old
list from a new one, and a silent guest never refuses a stop.

Each service in the answer keeps the fields that it has today. `isUnsettled` is new: a row is open
for its address. An address with no service is listed too, under `addressesWithoutService`, so an
agent can remove it.

### Logs

- With no service named, the answer has the lines of each, with its name.
- A follow never wakes the imp, and doesn't count as use of it. When the guest goes, it says
  `sleeping` and waits for `followImps`. Once the imp runs, it says `awake` and goes on from its
  cursor. It registers before it reads the imp's state, so it misses no wake, and also looks again
  every 5 seconds.
- Each time it opens the guest, the core runs the caller's check again. A refusal ends the follow.
- A character that a sleep splits is still decoded whole.
- A follow ends with `restarting` when impd stops, and with an error when the imp is removed or the
  log fails to open five times in a row.

## Constraints

- Only this feature writes `servicePorts`. Forks, moves and backups carry them in the
  [imp's definition](../core/the-imp.md).
- Two adds of one service run one after the other. The address belongs to the last that succeeded.
- A service is never on the public internet, whatever the imp is.
- No value of a service's variable is stored on the host, logged or listed.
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

| Boundary                             | Held by                                             | What that can't see                      |
| ------------------------------------ | --------------------------------------------------- | ---------------------------------------- |
| one writer of `servicePorts`         | a test that looks for the field in every `writeImp` | a change built under another name        |
| no hook waits in the queue of an add | a test that wakes an imp by an add                  | the core's guard doesn't know this queue |

## Builder decides

- what the digest covers, beyond the command, the user and the names of the variables
- how a definition from an older agent is read

## Accepted risks

- Two definitions that differ only in a variable's value have one digest. If impd dies while one
  replaces the other with another port, the new address may point at the old program. The list shows
  the address, requests to it fail, and adding the service again puts it right.
- A fork made between the address and the guest's answer has the address without the service. Its
  list shows that, and `services.remove` takes it away.

## Done when

- [ ] "it settles an address that a kill left without a service", killed after each commit
- [ ] "it keeps the address of a service that the guest did add before the kill"
- [ ] "it puts the old port back when a replace was cut before the guest heard of it"
- [ ] "it settles an add that got no answer at the next list, with no wake"
- [ ] "it settles an open row before it takes another address"
- [ ] "it keeps the port of a service that is replaced without one"
- [ ] "it wakes nothing for an address that is taken"
- [ ] "it wakes an imp that has an add under way, and the wake ends"
- [ ] "it lists an address that has no service, and removes it"
- [ ] "it refuses a service whose address impd keeps for itself", with `NAME_RESERVED`
