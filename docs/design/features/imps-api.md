# The API of imps

How does a caller make, read and change an imp, and how does one answer show what many features know
about it?

The core changes imps and knows no caller. This feature turns a request into a call on the core, and
an imp into what clients see. It has no table, no hook and no background work. This page is a
sketch.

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
await client.imps.update({ name: 'web', vcpus: 4, labels: { tier: 'shop' } }); // stopped imps only, for vcpus
await client.imps.explain({ name: 'web' }); // why it is awake, or why it will boot cold
```

| Procedure                 | Needs    | The core's call                            | Answers                 |
| ------------------------- | -------- | ------------------------------------------ | ----------------------- |
| `imps.list`, `imps.get`   | `read`   | `repairImp`, then `listImps` or `readImp`  | the view                |
| `imps.url`                | `read`   | `readImp`                                  | each address of the imp |
| `imps.explain`            | `read`   | `readImp`, `readColdReasons`, `listFiles`  | the reasons             |
| `imps.create`             | `manage` | `createImp`                                | `Changed`               |
| `imps.start`, `imps.wake` | `exec`   | `held.start`                               | `Changed`               |
| `imps.stop`, `imps.sleep` | `exec`   | `held.stop`, `held.sleep`                  | `Changed`               |
| `imps.update`             | `manage` | `writeImp`, or `held.resize(size, change)` | `Changed`               |
| `imps.resizeDisk`         | `manage` | `held.resize`                              | `Changed`               |
| `imps.remove`             | `manage` | `held.remove`                              | `Changed`               |

[`Changed`](../core/public-api.md#which-calls-answer-when) is the shape of each call that starts
work. Other features answer the other procedures of the `imps` group: `fork`, `hold`, `expose`, and
the network policy.

## Changing one

```ts
const stop = async (
  input: { readonly force?: boolean; readonly waitSeconds?: number },
  call: Call,
) => {
  const how = input.force === true ? 'forced' : 'asked';
  const begun = await needs.operations.begin(call.caller.principal.id, () =>
    needs.imps.withImp({ id: call.impID, by: call.by }, (held) =>
      held.stop({ how, why: 'api', isGraceful: true }),
    ),
  );

  return isRefused(begun)
    ? begun
    : needs.answerChange(begun, input.waitSeconds ?? 0, showOne(call));
};
```

```ts
const update = ({ impID: id, by, caller }: Call, size: ImpSize, change: ImpChange) =>
  needs.operations.begin(caller.principal.id, () =>
    Object.keys(size).length === 0
      ? needs.transact((trx) => needs.imps.writeImp(trx, { id, by }, change))
      : needs.imps.withImp({ id, by }, (held) => held.resize(size, change)),
  );
```

- An update is one commit. A refused label leaves the vCPUs as they were.
- An update of settings alone stores no work, so its `operationID` is `null`.
- The check for an update names the project and labels that the imp will have, so the
  [access service](../services/access.md) decides on both places.
- A stop, a sleep and a removal act on the ID that the server found once. `remove` also takes an
  `id`, and answers `NOT_FOUND` when the name now belongs to another imp.
- `wake` with `restartError: false` leaves an imp in `error` alone and answers `INVALID_STATE`. It
  looks at `held.imp.state` before it starts.
- A new name in the host's name space reaches HTTPS, the public address and the tailnet through
  `followImps` in those features. The update doesn't wait for them.

## Making one

```ts
const create = (input: CreateInput, call: Omit<Call, 'impID'>): ReturnType<Imps['createImp']> => {
  const resolve = async (): Promise<NewImp | Refused> => {
    const image = await needs.findImage(input.image ?? null); // reads only

    if (isRefused(image)) {
      return image;
    }

    const given: Given<'new'> = pickGiven(input, image); // defaults, sizes, a name when there is none
    const network = needs.toNetworkValue({
      policy: input.policy ?? needs.defaultPolicy,
      networks: input.networks ?? [],
    });

    return {
      from: { given, parts: [network] },
      by: needs.checkCreate(call, image, input),
      files: image.files,
      start: 'running',
      startedBy: call.caller.principal.id,
    };
  };

  return input.retryKey === undefined
    ? resolve().then((made) => (isRefused(made) ? made : needs.imps.createImp(made)))
    : needs.imps.createImp({
        retry: { caller: call.holder, key: input.retryKey, request: toRequest(input) },
        resolve,
      });
};
```

- The same key gives the first imp and its operation, also after the image has gone. A repeat runs
  no `resolve`.
- The answer has the operation before the boot. A cancel leaves no imp. A failed boot leaves the imp
  in `error`, to look into.
- `checkCreate` joins three rules: the caller may manage an imp with this name, project and labels;
  it may use the networks; and for a template it may manage the very imp that the template came
  from.

## Reading: repair first, then read plainly

```ts
const list = async (call: { readonly canSee: (imp: Imp) => boolean }) => {
  const before = (await needs.imps.listImps('shown')).filter(call.canSee);
  const awake = before.filter((imp) => imp.state === 'running' || imp.state === 'sleeping');

  await Promise.allSettled(awake.map((imp) => needs.imps.repairImp(imp.id))); // each only tries

  const imps = (await needs.imps.listImps('shown')).filter(call.canSee);

  return showAll(imps, await readSections(imps, call));
};
```

- A read wakes nothing and waits for no change under way. One imp that can't be repaired is shown as
  its row says, and the log has the reason.
- A helper that builds an image is hidden, and so is a staged copy. `get` answers `NOT_FOUND` for a
  hidden imp.
- `lastRequestAt` is "now" while a `proxy` use is open.

## One view from many features

Leases, sessions, the watchdog, public addresses and disk use each know something about an imp. None
is imported here. Each exports a schema of its own fields in its folder of the API contract, and a
function that reads them for many imps at once. The feature list joins the functions:

```ts
export type ReadSection<Fields extends object> = (
  imps: readonly Imp[],
  viewer: { readonly holder: string },
) => Promise<ReadonlyMap<ImpID, Fields>>;

export interface ImpSections {
  readonly leases: ReadSection<{ readonly leases?: Json }>;
  readonly watchdog: ReadSection<{ readonly agentSilentSince?: Date }>;
  readonly sessions: ReadSection<{ readonly sessions?: number }>;
  readonly publicExposure: ReadSection<{ readonly public?: Json }>;
  // …one for each feature whose contract folder exports fields for an imp
}

// in build-parts.ts
const impsAPI = createImpsAPI({
  ...needs,
  sections: {
    leases: leases.readImpSection,
    watchdog: watchdog.readImpSection,
    sessions: sessions.readImpSection,
    publicExposure: exposure.readImpSection,
  },
});
```

- `ImpSections` is a type that the contract makes from the exported fields. A feature that exports
  fields and isn't joined in the list doesn't compile, and neither do two that export one name.
- The view stays flat, so clients read `imp.sessions` as they do now.
- Each section has 2 seconds for the whole list. A late one or one that throws is left out, and the
  answer names it in `missing`. Reading `missing` tells an agent that a field is unknown and not
  empty.
- The memory that a running VM uses comes from `readUsage`, and `outdated` from comparing
  `imp.madeWith` with `readHostFacts`. `holdUntil` is the imp's own `awakeUntilMs`.
- `imps.url` and `imps.explain` are joined in the same way: the wake proxy, HTTPS, public exposure
  and tailnet names give addresses, and idle sleep gives the reason why an imp is awake.
- `allowedActions` comes from the caller's rights, the imp's state, its claim and its parked work.
  It is one pure function here. For an imp with parked work it holds only `remove`.

## Why an imp is as it is

```ts
interface Explained {
  readonly awake: { readonly because: string; readonly message: string } | null; // from idle sleep
  readonly keptBy: { readonly code: string; readonly message: string } | null; // the claim's words
  readonly parked: { readonly operationID: string; readonly why: string } | null;
  readonly lastColdBoots: readonly ColdBoot[];
  readonly nextBootIsCold: readonly string[]; // reasons, for a sleeping imp; empty when it will wake
  readonly removeKeeps: readonly { readonly files: FilesID; readonly keptBy: string }[];
}
```

Each field answers from rows or memory, so it still answers after old events are gone.

## What can arrive in the middle

| Event                               | Outcome                                                                                                      |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| impd dies before the work is stored | nothing happened, and the client asks again                                                                  |
| impd dies after it                  | the [work goes on](../core/life.md); the client finds it by its ID, by the retry key or in `operations.list` |
| the caller leaves                   | the work goes on                                                                                             |
| a cancel of a create                | no imp; `TOO_LATE` once its boot has ended                                                                   |
| the imp is removed during a list    | it is left out, or a section has nothing for it                                                              |
| a section fails                     | the view comes without its fields, and says so                                                               |
| the imp is claimed                  | reads answer; changes are refused in the claim's words                                                       |

## Where it strains

- **A new field in the view** costs its feature two folders, as each new procedure does: see the
  [overview](../overview.md#open-questions). No file of this feature changes.

## Today's behaviour

| Behaviour                                                        | Here                                                                       | Held by                                                                                                                    |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| a list shows only what the caller may see                        | kept                                                                       | `create-imp-routes.test.ts`: "#imps.list shows a caller whose grant covers dev-* only the imps with no project that match" |
| a create checks the image that it uses                           | kept                                                                       | the same: "#imps.create checks a scoped caller and creates from one resolved record"                                       |
| a template needs manage on its own source                        | kept                                                                       | the same: "#imps.create refuses a scoped caller the template of an imp that another imp has since replaced"                |
| an update decides on the old place and the new                   | kept                                                                       | the same: "#imps.update decides a move to another project again on the grants its token’s row holds, and changes nothing"  |
| an update answers with a warning when the DNS record isn't there | changed: the public address in the view says so, whoever changed the label | the builder writes "it shows a public address whose record is late"                                                        |
| `list` can include image builders                                | dropped: they are hidden, and the builds list shows them                   | the builder writes "it lists no helper"                                                                                    |

## Builder decides

- which readable name a create without one gets, and the words of each reason in `explain`
- how the 2 seconds are kept, and whether a section reads in batches

## Designer's calls and assumptions

- `start` and `wake` both stay. They do the same, but for `restartError`, and every client uses one.
- An answer with a missing section is an answer. Turned down: failing the whole list, which would
  let one slow feature hide every imp.

## Done when

- [ ] "it answers a stop with its operation, and with the result when the caller waits"
- [ ] "it changes the size and the labels in one commit, or neither"
- [ ] "it gives the first imp for a repeated key after the image has gone"
- [ ] "it repairs an imp whose VM died, and lists it as stopped"
- [ ] "it lists every imp when the repair of one throws"
- [ ] "it answers without a section that is late, and names it"
- [ ] "it doesn't compile when a feature's fields are not joined"
- [ ] "it allows only a removal for an imp with parked work"
- [ ] "it explains why an imp is awake: by a lease, an open connection and its CPU"
