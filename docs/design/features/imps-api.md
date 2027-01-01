# The API of imps

This page settles how a caller makes, reads and changes an imp, and how one answer shows what many
features know about it. The core changes imps and knows no caller. This feature turns a request into
a call on the core, and an imp into what clients see. It has no table, no hook, no stored work and
no background work.

## The calls

```ts
const made = await client.imps.create({
  name: 'web',
  image: 'node',
  retryKey: 'create-web',
  waitSeconds: 25,
});
// { operationID: 'op_7k', state: 'succeeded', result: { id, name: 'web', state: 'running', … }, error: null }

await client.imps.stop({ name: 'web' }); // refused with LEASED when somebody keeps it awake
await client.imps.update({ name: 'web', vcpus: 4, labels: { tier: 'shop' } }); // vcpus needs a stopped imp
await client.imps.explain({ name: 'web' }); // why it is awake, or why it will boot cold
```

| Procedure                 | Needs    | The core's call                            | Answers                                   | Codes of its own                                                                    |
| ------------------------- | -------- | ------------------------------------------ | ----------------------------------------- | ----------------------------------------------------------------------------------- |
| `imps.list`               | `read`   | `listImps('shown')`                        | the view of each imp that the caller sees |                                                                                     |
| `imps.get`                | `read`   | `repairImp`                                | the view                                  |                                                                                     |
| `imps.url`                | `read`   | `readImp`                                  | `{ addresses, missing? }`                 |                                                                                     |
| `imps.explain`            | `read`   | `readImp`, `readColdReasons`               | `Explained`                               |                                                                                     |
| `imps.create`             | `manage` | `createImp`                                | `Changed`                                 | `CONFLICT`, `NAME_RESERVED`, `BAD_REQUEST`, `NOT_FOUND`, `FILES_MISSING`; may start |
| `imps.start`, `imps.wake` | `exec`   | `held.start`                               | `Changed`                                 | `INVALID_STATE`; may start                                                          |
| `imps.stop`, `imps.sleep` | `exec`   | `held.stop`, `held.sleep`                  | `Changed`                                 | `INVALID_STATE`; may stop                                                           |
| `imps.update`             | `manage` | `writeImp`, or `held.resize(size, change)` | `Changed`                                 | `CONFLICT`, `NAME_RESERVED`, `INVALID_STATE`, `VM_ALIVE`                            |
| `imps.resizeDisk`         | `manage` | `held.resize`                              | `Changed`                                 | `AGENT_OUTDATED`, `BAD_REQUEST`, `DISK_FULL`, `INVALID_STATE`, `VM_ALIVE`           |
| `imps.remove`             | `manage` | `held.remove`                              | `Changed`, with `result: null` at the end |                                                                                     |

- In 9.2, `imps.resizeDisk` stays separate from `imps.update`. After the access and state checks,
  the core converts the requested MiB to bytes. An exact match with the size on the row returns the
  imp with no operation, and without retrying [`fit`](../core/life.md#disk-growth). A growth ends
  after `fit`. If the running guest cannot grow its file system, the answer and the operation fail
  with `AGENT_OUTDATED` for an old agent or `INTERNAL_SERVER_ERROR` otherwise, though the disk has
  grown.
- "May start" and "may stop" are the [`may`](../core/public-api.md#refusals-on-the-wire) of the
  procedure. It adds the core's codes for a start or a stop, and those of other features' hooks,
  such as `LEASED`.
- When `createImp` answers `FILES_MISSING` or `FILES_REMOVING`, the image may have gone after it was
  found. The feature runs `resolve` and `createImp` once more: `findImage` then gives newer files or
  `NOT_FOUND`. When `FILES_MISSING` comes a second time, it is the answer.
- The other procedures of the `imps` group are in the folder of the feature that answers them:
  `fork`, `hold`, `expose`, `unexpose`, `policy` and `setPolicy`.
- An answer that has an imp shows the view that this page builds for that caller.

## What it needs

```ts
export interface ImpsAPIDeps {
  readonly imps: Pick<
    Imps,
    | 'readImp'
    | 'listImps'
    | 'repairImp'
    | 'withImp'
    | 'writeImp'
    | 'createImp'
    | 'findNameClash'
    | 'findLease'
    | 'readUsage'
    | 'readHostFacts'
    | 'readColdReasons'
  >;
  readonly transact: Core['transact'];
  readonly operations: Pick<Operations, 'begin' | 'list'>;
  readonly readDiskUse: Files['readDiskUse'];
  readonly access: Pick<Access, 'decideImp' | 'checkImp' | 'checkCreate' | 'checkHost' | 'canSee'>;
  readonly images: Pick<Images, 'findImage' | 'recordUse'>;
  readonly toNetworkValue: NetworkPolicy['toValue'];

  // every other part of the feature list
  readonly parts: readonly SharedAnswers[];
  readonly settings: ImpDefaults;
  readonly nowMs: () => number;
  readonly log: Log;
}

export interface ImpDefaults {
  readonly vcpus: number;
  readonly memoryMib: number;
  readonly diskMib: number;
  readonly httpPort: number;
  readonly cpuWeight: number;
  readonly policy: EgressPolicy;
}
```

## Changing one

```ts
const update = async (call: Call, size: ImpSize, change: ImpChange) => {
  const { impID: id, caller } = call;
  const by = deps.access.checkImp(caller, { scope: 'manage', change }); // where it is, and where it will be
  const begun = await deps.operations.begin<Imp>(caller.principal.id, () =>
    Object.keys(size).length === 0
      ? deps.transact((trx) => deps.imps.writeImp(trx, { id, by }, change))
      : deps.imps.withImp({ id, by }, (held) => held.resize(size, change)),
  );

  return call.answer(begun, (imp) => showOne(imp, caller));
};
```

- A stop, a sleep, a start and a removal have the same shape, with `withImp` and one call on `held`.
  `force: true` stops with `how: 'forced'`, and without it `how` is `'asked'`. `why` is `'api'`.
- An update takes `vcpus`, `cpuLimit`, `cpuWeight`, `httpPort`, `project` and `labels`. It is one
  commit, so a refused label leaves the vCPUs as they were. An update that changes only settings
  answers with `operationID: null`.
- The `change` in the check matters only when it has a new project or labels: one grant must cover
  the imp in both places.
- A CPU limit or weight is on the VM's cgroup by the time the update answers. Labels that are given
  replace the whole set, and `project: null` takes the imp out of its project.
- A stop, a sleep and a removal act on the ID that the server found once. `remove` also takes an
  `id`, and answers `NOT_FOUND` when the name belongs to another imp by now.
- `wake` with `restartError: false` answers `INVALID_STATE` for an imp in `error`. It looks at
  `held.imp.state` before it starts. Without the field it boots that imp, as `start` does.
- A new project changes the host name of an imp. HTTPS, the public address and the tailnet hear of
  it through `followImps`, and the update doesn't wait for them.

## Making one

```ts
const buildCreateCheck =
  (caller: Caller, image: Image): Check =>
  async (trx, imp) => {
    const refused = await deps.access.checkCreate(caller)(trx, imp);

    if (refused !== null || image.kind !== 'template') {
      return refused;
    }

    // a template holds the disk of the imp it came from
    const source =
      image.sourceImp === null ? null : await deps.imps.readImp(toImpID(image.sourceImp), trx);

    return source === null
      ? deps.access.checkHost(caller, 'manage')(trx)
      : deps.access.checkImp(caller, { scope: 'manage' })(trx, source);
  };

const create = async (input: CreateInput, call: HostCall) => {
  const { caller, holder } = call;

  const resolve = async (): Promise<NewImp | Refused> => {
    const image = await deps.images.findImage(input.image ?? null);

    if (isRefused(image)) {
      return image;
    }

    const network = deps.toNetworkValue({
      policy: input.policy ?? deps.settings.policy,
      networks: input.networks ?? [],
    });

    return {
      from: { given: pickGiven(input, image, caller.principal), parts: [network] },
      by: buildCreateCheck(caller, image),
      files: image.files,
      start: 'running',
      startedBy: caller.principal.id,
      also: deps.images.recordUse,
    };
  };

  const key = input.retryKey;
  const retry = key === undefined ? null : { caller: holder, key, request: toRequest(input) };
  const wanted = retry === null ? await resolve() : { retry, resolve };
  const made = isRefused(wanted) ? wanted : await deps.imps.createImp(wanted);

  return call.answer(await hideFromStranger(made, caller), (imp) => showOne(imp, caller));
};
```

- `pickSettings(input, defaults)` is pure code in this feature's `public.ts`. It gives every setting
  that needs no image, from the input and then from `ImpDefaults`. `system.fits` uses it too.
  `pickGiven` adds what the image and the caller decide. The rest are fixed: the image's first name
  and digest, no service ports, `maxMemoryMib` equal to `memoryMib` when left out, `isBackedUp` true
  unless `backup` is false, `needsNewIdentity` true, `needsDiskGrow` true when the disk is larger
  than the image's, and the caller as the owner when `canOwn` is true.
- The default disk is the larger of `ImpDefaults.diskMib` and the image's `diskBytes`. An asked size
  below the image's is refused with `BAD_REQUEST`, which names both sizes.
- `checkFit` answers with `findNameClash` for the name, and with nothing when the input has no name.
- `refusals.CONFLICT` of this feature takes out each of `data.impIDs` that the caller can't see, for
  every procedure. The core's message names no imp.
- The same key gives the first imp and its operation, even after the image has gone. A repeat runs
  no `resolve`. `hideFromStranger` turns it into `CONFLICT` when the caller may no longer see that
  imp.
- `toRequest` is the input without `retryKey` and `waitSeconds`.
- [Access](../services/access.md#the-decision) sets the scope for creating an imp on an existing
  private network. Network policy refuses a missing network in the same transaction.
- A cancel leaves no imp. A failed boot leaves the imp in `error`, so that somebody can look into
  it.

## One view from many features

```ts
const showAll = async (imps: readonly Imp[], caller: Caller) => {
  const shares = await Promise.all(
    deps.parts.map(async (part) => ({
      part: part.name,
      fields:
        part.impFields === undefined
          ? NO_FIELDS
          : await readWithin(2000, part.impFields, imps, caller),
    })),
  );
  const missing = shares.filter((share) => share.fields === 'missing').map((share) => share.part);

  return Promise.all(imps.map((imp) => buildView(imp, caller, shares, missing)));
};
```

The API server takes this function as `call.showImp`, for every feature whose answer has an imp.
`buildView` puts the fields of all shares beside the core's, flat, so a client reads `imp.sessions`
and `imp.leases` alike. `showCore`, in
[`create-base-views.ts`](../../../services/daemon/src/features/imps-api/create-base-views.ts), gives
the fields that come from the row, and the port and the URL that the host's settings give its slot
and its name. An [event](./events-and-operations.md#what-an-event-says) uses it for an imp that left
its caller's sight. The other fields come from these:

| Field                            | From                                                                                                                                                                             |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `missing`                        | the names of the parts that were late or failed; left out when there are none                                                                                                    |
| `canExec`                        | the access service's current decision on `exec` for this caller and this imp                                                                                                     |
| `allowedActions`                 | the table below                                                                                                                                                                  |
| `holdUntil`, in `showCore`       | `awakeUntilMs`, while it is ahead; the last time that a date can hold when it has no end                                                                                         |
| `lastRequestAt`                  | now while a `proxy` use is open, else `lastRequestAtMs`                                                                                                                          |
| `ramMib`, `rssMib`, `pluggedMib` | the core's `readUsage(imp.vmID)`: `ramMib`, `residentMib`, `pluggedMib`                                                                                                          |
| `outdated`                       | the names of the parts that differ between `madeWith` and `readHostFacts()`, of `firecracker`, `kernel`, `agent`, `impd` and `ipv6`: the drivers give the facts under these keys |
| `coldBootReason`                 | the cause of the last of `coldBoots`, for a running imp whose last start was cold                                                                                                |
| `nextBootReason`                 | the first of `readColdReasons`, for a sleeping imp                                                                                                                               |
| `ip`                             | `findLease(imp.id)`                                                                                                                                                              |
| `inner`                          | the [guest activity](../../../services/daemon/src/services/guest-activity/DESIGN.md) service, as a share                                                                         |
| `port`, `url`                    | the ports of the [wake proxy](../services/wake-proxy.md)                                                                                                                         |
| `move`                           | [moves](./moves.md), as a share                                                                                                                                                  |
| `diskUsage`                      | `readDiskUse().imps`, measured in the background                                                                                                                                 |

- One share has 2 seconds for the whole list. A share that is late or throws is left out and named
  in `missing` on each imp, and the log has the reason. So one slow feature never hides the imps.
- A part declares its fields in its own `public.ts`. See
  [features and wiring](../core/features-and-wiring.md#when-one-answer-has-facts-from-many-parts).
- `imps.url` joins `listAddresses` in the same way, and so does the reason why an imp is awake.

### What the caller may do

Compute `canExec` for each caller on the visible imp. Never cache it across calls. A claim or parked
work can prevent starting new work without changing permission to read the output of a running
command. Use `allowedActions` for what can start now.

| Action   | Procedures                                 | Right                | In the state                              |
| -------- | ------------------------------------------ | -------------------- | ----------------------------------------- |
| `use`    | running a program, a connection, a lease   | `exec`               | any but `creating`                        |
| `start`  | `imps.start`, `imps.wake`                  | `exec`               | `sleeping`, `stopped`, `error`            |
| `sleep`  | `imps.sleep`                               | `exec`               | `running`                                 |
| `stop`   | `imps.stop`                                | `exec`               | `running`, `sleeping`, `error`            |
| `update` | `imps.update`, `imps.resizeDisk`, exposure | `manage`             | any but `creating`                        |
| `copy`   | a fork, a move                             | `manage`, `isCopied` | `running`, `sleeping`, `stopped`, `error` |
| `remove` | `imps.remove`                              | `manage`             | any                                       |

One pure function gives the list, from `access.decideImp`, the state, the claim and the parked work.
A claimed imp allows nothing. One with parked work allows only `remove`. A listed action can still
be refused, such as a stop by a lease, or a copy while a VM won't die. A call that would change
nothing, such as the start of a running imp, succeeds and isn't listed.

## Reading

- A read wakes nothing and waits for no change under way.
- `imps.list` repairs nothing, so an imp whose VM just died shows as running until the next pass of
  [guest activity](../../../services/daemon/src/services/guest-activity/DESIGN.md), 2 seconds at
  most. `imps.get` calls `repairImp`, which only tries. When that throws, it answers with `readImp`
  and logs the reason.
- A hidden imp, such as a helper that builds an image or a staged copy, is in no list. `get` answers
  `NOT_FOUND` for it.

## Why an imp is as it is

```ts
interface Explained {
  // from the part that knows; null when it isn't running
  readonly awake: AwakeBecause | null;

  // the claim's own words, for an imp that somebody claims
  readonly claimed: ChangedError | null;
  readonly parked: { readonly operationID: string; readonly why: string } | null;
  readonly lastColdBoots: readonly ColdBoot[];

  // for a sleeping imp; empty when it will wake with its memory
  readonly nextBootIsCold: readonly string[];
}
```

- `parked` is the open operation of the imp in the state `parked`, from `operations.list`.
- The [watchdog](./watchdog.md) keeps the memory of a guest that hung. Its ID is a field of the
  imp's view, so this answer doesn't repeat it.
- Each field answers from rows or memory, so it still answers when old events are gone.
- `awake` is the first answer that a part's `explainAwake` gives.

## What can arrive in the middle

| Event                               | Outcome                                                                                                      |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| impd dies before the work is stored | nothing happened, and the client asks again                                                                  |
| impd dies after it                  | the [work goes on](../core/life.md); the client finds it by its ID, by the retry key or in `operations.list` |
| a cancel of a create                | no imp; `TOO_LATE` once `finish` has started                                                                 |
| the imp is removed during a list    | it is left out, or a share has nothing for it                                                                |
| a share fails                       | the view comes without its fields, and names the part in `missing`                                           |
| the imp is claimed                  | reads answer; changes are refused in the claim's words                                                       |

## Today's behaviour

The tests are in `create-imps-api.test.ts`, but for the ones that the builder writes.

| Behaviour                                                         | Here                                                          | Held by                                                                                                         |
| ----------------------------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| a list shows only what the caller may see                         | kept                                                          | "#imps.list shows a caller whose grant covers dev-* only the imps with no project that match"                   |
| a create checks the image that it uses                            | kept                                                          | "#imps.create checks a scoped caller and creates from one resolved record"                                      |
| a template needs manage on its own source                         | kept                                                          | "#imps.create refuses a scoped caller the template of an imp that another imp has since replaced"               |
| an update decides on the old place and the new                    | kept                                                          | "#imps.update decides a move to another project again on the grants its token’s row holds, and changes nothing" |
| a list repairs each imp whose VM died                             | changed: guest activity does, within 2 s                      | `it lists 100 imps without writing any row, even when their VMs have died`                                      |
| an update answers with a warning when the DNS record isn't there  | changed: the `public` of its view says so, whoever changed it | the [public exposure](./public-exposure.md) page                                                                |
| an imp from an ordinary image boots with no reset of its identity | changed: every new imp gets its own                           | `it gives every new imp an identity` in `create-impd-templates.test.ts`                                         |
| the field `fallback` says why a wake became a cold boot           | changed: `coldBootReason` and `imps.explain` say it in words  | `it says why the next wake of a sleeping imp is cold, and nothing keeps it awake`                               |
| the field `diskUsage` splits shared from exclusive bytes          | changed: one figure, and whether it is an upper bound         | `#imps.get shows what an imp's disk takes`                                                                      |
| `list` can include image builders                                 | dropped: they are hidden, and the builds list shows them      | `#imps.list lists no helper` in `api/create-router.test.ts`                                                     |
| `imps.url` has one field for each kind of address                 | changed: one list, each address with its kind                 | `it lists the addresses that each part gives`                                                                   |

## Builder decides

- which readable name a create without one gets
- the words of each reason in `explain`, and whether a share reads in batches

## Done when

Look beside each tick for the check and beside each struck item for the reason. Unticked items
remain open. Each path starts in `services/daemon/src/`.

Each line is a test of this feature, on the test daemon unless it says more.

- [x] "it answers a stop with its operation, and with the result when the caller waits":
      `it answers a $action with its operation before the work ends` and
      `it answers a $action with the imp when the work ends within the wait`, in the rows of a stop,
      in `features/imps-api/create-imps-api.test.ts`
- [x] "it changes the size and the labels in one commit, or neither":
      `#imps.update changes the size and the labels in one commit` and
      `#imps.update changes neither the size nor the labels when it refuses the new project` in
      `features/imps-api/create-imps-api.test.ts`
- [x] "it answers a change of settings with no operation":
      `#imps.update answers a change of $title with the imp and no operation` in
      `features/imps-api/create-imps-api.test.ts`
- [x] "it gives the first imp for a repeated key after the image has gone":
      `it answers a repeated create with the first imp after its image has gone` in
      `core/create/create-new-imps.test.ts`
- [x] A repeated key is refused when its caller can no longer see the imp:
      `#imps.create refuses a retry once the caller can no longer read the imp` in
      `features/events-and-operations/create-operation-routes.test.ts`
- [x] No imp is made on a network that doesn't exist:
      `it leaves no imp when a create names a network that does not exist` in
      `services/network-policy/network-service.test.ts`
- [x] "it repairs nothing in a list", and "it repairs the one imp that a caller reads":
      `it lists 100 imps without writing any row, even when their VMs have died` and
      `it returns the committed row and logs the cause when a repair fails during cleanup` in
      `core/life/match/check-liveness.test.ts`
- [x] "it answers without a share that is late, and names its part":
      `it gives each imp its own measured fields, and names the shares that are late` in
      `features/imps-api/create-base-views.test.ts`
- [x] An imp with parked work allows only a removal, and a claimed one nothing:
      `#imps.get allows only a removal for an imp with parked work` in
      `features/events-and-operations/create-operation-routes.test.ts`, and
      `it allows nothing for an imp that somebody claims` in
      `features/imps-api/create-imp-views.test.ts`
- [x] No listed action but a move is refused for the imp's state. Each state with each listed action
      runs against the real calls, with a fork for `copy`, and the VM of each imp but the running
      one is gone: `it lists for a %s imp the action %s, which impd then takes` in
      `features/imps-api/create-imp-views.test.ts`
- ~~No move is refused for the state of an imp that lists `copy`.~~ Struck, because `copy` stands
  for a fork too, and an imp in `error` can be forked. A move refuses that imp with `INVALID_STATE`,
  and says so.
- [x] A disk smaller than its image's is refused, and a larger one is filled:
      `it refuses a disk smaller than its image filesystem` and
      `it grows the filesystem of a new disk on the host before the first boot` in
      `core/life/grow/create-resizes.test.ts`
- [x] "it makes the imp from newer files when its image is replaced meanwhile":
      `#imps.create makes the imp from newer files when its image is replaced meanwhile` in
      `features/imps-api/create-imps-api.test.ts`
- [x] "it names no imp that the caller can't see when a name is taken":
      `#imps.create refuses a taken name without naming an imp that the caller cannot see` in
      `features/imps-api/create-imps-api.test.ts`
- ~~"it gives a field for each one of the imp's schema", with every part in the list.~~ Struck,
  because an optional field shows only on an imp that has it, so no one imp has them all. The part
  that adds a field tests it.
- [x] It explains why an imp is awake, by a lease, an open connection and its CPU:
      `it explains that a lease keeps an imp awake` in `features/leases/create-leases.test.ts`, and
      `it explains that an open connection keeps an imp awake` and
      `it explains that its CPU keeps an imp awake` in `features/imps-api/read-explanation.test.ts`
