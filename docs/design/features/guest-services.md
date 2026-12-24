# Programs a guest keeps running, and their addresses

How does a service in a guest get an address on the host, when the two are stored in different
places?

A service is a program that the guest agent starts and keeps up. Its definition lives in the guest.
Its address, such as `api--web`, lives in the imp's row, so a request finds it while the imp sleeps
and a guest can't take a name by itself. This feature keeps the two in step. It is a sketch that
tests the core.

## Adding a service with an address

The address comes first, because another imp may hold it, and a refusal then wakes nothing. The add
in the guest may wake the imp, so the two can't share a turn or a transaction. A row in the same
commit as the address says that the guest hasn't answered yet.

```ts
export interface GuestServiceNeeds {
  readonly imps: Pick<Imps, 'openGuest' | 'readImp' | 'writeImp' | 'followImps'>;
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;

  // the guest agent's protocol, from the drivers; 10 s each, then it throws
  readonly guest: {
    readonly list: (dial: Guest['dial']) => Promise<readonly Service[]>;
    readonly add: (dial: Guest['dial'], service: NewService) => Promise<Refused | null>;
    readonly remove: (dial: Guest['dial'], name: string) => Promise<Refused | null>;
  };
}

// as the guest lists it: the names of its variables, never their values
export type Service = {
  readonly name: string;
  readonly argv: readonly string[];
  readonly user: string;
  readonly envNames: readonly string[];
  readonly state: string;
};

interface ServiceTables {
  readonly own: Record<never, never>;
  readonly perImp: {
    readonly saved_services: {
      readonly impID: ImpID;
      readonly run: string;
      readonly services: readonly Service[];
    };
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
const takeAddress = (ask: Ask, service: string, port: number | null, digest: string) =>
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

const addService = (ask: Ask, service: NewService, port: number | null) =>
  inOrder(ask.id, service.name, async (): Promise<Refused | null> => {
    const refused = await takeAddress(ask, service.name, port, readDigest(service));

    if (refused !== null) {
      return refused;
    }

    const guest = await needs.imps.openGuest(ask, { countAs: 'exec', mode: 'wake' });

    if (isRefused(guest)) {
      await settle(ask.id, service.name, 'put back');

      return guest;
    }

    try {
      const answer = await needs.guest.add(guest.dial, service);
      await settle(ask.id, service.name, answer === null ? 'keep' : 'put back');

      return answer;
    } finally {
      guest.end();
    }
  });
```

When the guest gives no answer, the add throws and the row stays, because nobody knows whether the
service is there. `services.list` shows the address as unsettled, and the next section settles it.

A removal goes the other way round: a row with `digest: null`, then the guest, then the address. A
service that the guest no longer has still loses its address.

## Hard case: impd dies between the address and the guest

The row is still there. The feature looks at it when the imp's guest next runs: in `afterImps` for
an imp that runs already, and in `afterStart` for one that wakes.

```ts
const hooks: Hooks = {
  afterStart: async (guest) => {
    const open = await tables
      .select()
      .from('unsettled_addresses')
      .where('impID', '=', guest.imp.id)
      .list();
    const left = open.filter((row) => !isUnderWay(row.impID, row.service)); // its own add settles it

    if (left.length === 0) {
      return;
    }

    const services = await needs.guest.list(guest.dial);

    for (const row of left) {
      const found = services.find((each) => each.name === row.service);
      await settle(row.impID, row.service, decideAddress(row, found));
    }
  },
};

const decideAddress = (row: { readonly digest: string | null }, found: Service | undefined) => {
  if (found === undefined) {
    return 'drop'; // no service, so no address
  }

  return row.digest === readDigest(found) ? 'keep' : 'put back';
};
```

`settle` removes the row and writes the port in one transaction. It does nothing when the row is
gone, so it is safe to repeat. The core refuses it while the imp is claimed, and the row waits.

## Listing

`services.list` opens the guest with `countAs: null` and `mode: 'wait'`, and gives up its wait after
10 seconds. It never wakes. For a sleeping imp it answers what the sleep saved, and for a stopped
one `INVALID_STATE`.

`beforeStop` asks the guest for the list, and returns the row to store, as
[sessions](./sessions.md#hard-case-a-sleep-that-saves-the-list) does. The same `run` tells an old
list from a new one, and a silent guest never refuses a stop.

Each service in the answer has its address, and `isUnsettled` when a row is open for it. An address
with no service is listed too, so an agent can remove it.

## Logs

- A plain read wakes the imp and counts as `exec`.
- A follow never wakes the imp and counts nothing. It opens the guest with `countAs: null` and
  `mode: 'now'`, and sends each line with its cursor.
- When the guest goes, the follow says `sleeping` and waits for `followImps`. Once the imp runs, it
  says `awake` and goes on from its cursor. It registers before it reads the imp's state, so it
  misses no wake, and also looks again every 5 seconds.
- Each time it opens the guest, the core runs the caller's check again.
- A character that a sleep splits is still decoded whole.
- A follow ends with `restarting` when impd stops, and with an error when the imp is removed or the
  log fails to open five times in a row.

## Procedures

| Procedure                           | Needs                                            |
| ----------------------------------- | ------------------------------------------------ |
| `services.list`                     | `read`                                           |
| `services.add`, `remove`, `restart` | `exec`; `manage` for a service that runs as root |
| `services.add` with a port          | `manage`                                         |
| `services.logs`                     | `exec`                                           |

A service whose user nobody can tell counts as root. An add of a service that exists replaces it. An
add without a port takes the address away.

## Constraints

- Only this feature writes `servicePorts`. Forks, moves and backups carry them in the
  [imp's definition](../core/the-imp.md).
- Two adds of one service run one after the other. The address belongs to the last that succeeded.
- A service is never on the public internet, whatever the imp is.
- The guest agent lists the names of a service's variables and never their values. No value is
  stored on the host or logged.
- The [wake proxy](../services/wake-proxy.md) reads the ports from the imp, and calls nothing here.

## What can arrive in the middle of an add

| Event              | Before the address commits | Before the guest answers                               | After it answers                      |
| ------------------ | -------------------------- | ------------------------------------------------------ | ------------------------------------- |
| impd is killed     | nothing happened           | the row stays, and is settled when the guest next runs | the same, and `keep` is decided       |
| the guest dies     | nothing                    | the add fails, and the row stays                       | the service starts with the next boot |
| the imp is stopped | nothing                    | the add fails, and the row stays                       | nothing                               |
| the imp is claimed | refused                    | the add may still land in the guest; the row waits     | the row waits                         |
| the imp is removed | refused                    | the row goes with the imp                              | the same                              |
| the same add twice | one after the other        | one after the other                                    | the second replaces the first         |

## Today's behaviour

| Behaviour                                         | Here                           | Test                                                                               |
| ------------------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------- |
| a taken address is refused, and no service starts | kept                           | "it refuses a port whose address an imp holds, and starts no service"              |
| a refused replace keeps the old port              | kept                           | "it keeps the old port when the agent refuses a replace that names another"        |
| two adds race                                     | kept                           | "it keeps the port of the add that won when two adds of one service race"          |
| a follow waits out a sleep                        | kept                           | "it waits out a sleep in a follow without a wake, and goes on from its cursor"     |
| an exec caller can't touch a root service         | kept                           | "it refuses an exec-scope add of a service that runs as root as FORBIDDEN"         |
| a cut add is put right                            | new                            | the builder writes "it settles an address that a kill left without a service"      |
| a sleep saves the list                            | kept, in a row of this feature | "it lists a sleeping imp’s services as its sleep recorded them, and wakes nothing" |

## Where it strains

- **A field of the core with one writer outside it.** The core holds the ports, because imps and
  services share one space of names. No type says that only this feature writes them.
- **A queue of its own.** `inOrder` waits while an add waits for a wake. No hook may enter it, or a
  wake would wait for itself, so `afterStart` passes over an add that is under way. The core's guard
  can't see that.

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
- [ ] "it wakes nothing for an address that is taken"
- [ ] "it settles nothing for an add that is under way, although its own wake asks"
- [ ] "it lists an address that has no service"
- [ ] "it takes no wait of its own in a hook"
