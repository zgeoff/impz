# A Tailscale name for each imp

How does each imp get a name of its own on the tailnet, and who may take it away?

With this feature on, `https://<prefix><label>.<tailnet>.ts.net` reaches the imp, and Tailscale
holds the certificate. The name is a Tailscale service, which any host of the tailnet could take. So
impd changes only the services that carry its own host ID.

```ts
export interface TailnetNamesDeps {
  readonly imps: Pick<Imps, 'listImps' | 'followImps'>;
  readonly hostID: HostIdentity['hostID'];
  readonly listen: WakeProxy['listen'];
  readonly services: TailscaleServices; // adapter: Tailscale's API
  readonly serve: TailscaleServe; // adapter: the serve settings of this host's tailscaled
  readonly readSuffix: () => Promise<string | null>; // the tailnet's own; null: unknown
  readonly settings: TailnetNamesSettings | null; // null: IMP_TAILNET_NAMES isn't on
  readonly log: Log;
}

export interface TailnetNamesSettings {
  readonly prefix: string; // IMP_TAILNET_NAME_PREFIX
  readonly socketFolder: string;
  readonly credentialFile: string; // IMP_TAILNET_OAUTH_FILE
}

export interface TailnetNames extends Feature, ApiPart {
  // For whoever hands an imp to another host: lets the name go, and never refuses.
  readonly releaseName: (id: ImpID) => Promise<void>;

  // null until the imp's own name is live
  readonly readUrl: (imp: Pick<Imp, 'id' | 'project' | 'name'>) => string | null;
}

// what readHostInfo answers
export interface TailnetNamesInfo {
  readonly live: number;
  readonly failed: readonly {
    readonly imp: string;
    readonly service: string;
    readonly error: string;
  }[];
}

interface TailscaleService {
  readonly name: string;
  readonly owner: string | null; // the host ID that impd wrote; null: not made by impd
}

interface TailscaleServices {
  readonly list: () => Promise<readonly TailscaleService[]>;
  readonly read: (name: string) => Promise<TailscaleService | null>;
  readonly write: (service: TailscaleService) => Promise<void>;
  readonly remove: (name: string) => Promise<void>;
}

interface TailscaleServe {
  readonly list: () => Promise<readonly { readonly name: string; readonly target: string }[]>;
  readonly set: (name: string, socket: string) => Promise<void>; // both handlers in one change
  readonly clear: (name: string) => Promise<void>;
}
```

## One socket for each imp

Tailscale sends the requests for a name to a Unix socket, and only that name's requests come there.
So the socket stands for one imp, whatever `Host` a client sends.

```ts
function openSocket(imp: Imp): ProxyListener {
  const service = formatService(imp);

  return deps.listen({ unix: buildSocketPath(imp.id, service) }, async () => ({
    kind: 'imp',
    id: imp.id,
    service: null,
    by: 'impd',
    isStill: (now) => formatService(now) === service, // 404 after a new project
    visitor: 'tailnet',
    dropsAuthorization: false,
    keepsForwardedHost: true, // tailscaled is the only caller, and sends the name as X-Forwarded-Host
  }));
}
```

- The path is a hash of the imp's ID and the service, under 107 bytes, in a folder with mode 0700.
  So an old serve entry can't reach a new imp of the same name.
- A socket file that a killed impd left is removed before the new one is bound. A file that belongs
  to no imp is removed in the full pass.

## One pass

Passes run one at a time: at `open`, without holding up the start, every 10 minutes as a loop, and
after a change that `followImps('shown')` reports. A pass compares three lists: the imps, the
services of the tailnet and what this host serves.

For an imp whose name isn't live:

1. Open its socket.
2. Read the service again. When another owner has it, stop: the name failed.
3. Write the service with this host's ID as its owner.
4. Point the host's serve settings at the socket, both handlers in one change. When the socket
   closed since step 1, stop before this.
5. Look again whether the socket is still served. If not, clear the settings.

For a service of this host that no imp has:

1. Read the service again, and then the imps. When one has the label now, leave the service.
2. Clear the serve settings.
3. Remove the service if this host still owns it.

- Skip an imp that is claimed: write nothing for it and take nothing away. It is still this host's
  until its owner hides it.
- When Tailscale's API gives no answer, remove only an entry that points at a port of a slot, since
  another imp may have that slot now.
- An outage never holds up a start, a create or a wake.
- A name longer than Tailscale allows, or one that ends in a hyphen, gets no service. The reason is
  in `failed`.
- With no answer from `readSuffix`, the pass takes no new name and removes none.
- `credentialFile` must have mode 0600. A refused token is dropped and asked for again.

## Handing a name over

Two hosts can't both have the name, and the new host asks for it as soon as it hears that the imp is
its own. So the sending host lets go first:

```ts
// moves takes it as "beforeHandover", through the feature list
const releaseName = (id: ImpID) =>
  runInPass(async () => {
    const name = states.get(id)?.service;

    if (name === undefined) {
      await runPass(); // after a restart, a pass finds the service that no imp has
    } else {
      await clearServe(name);
      await removeOwnService(name); // reads it first, and leaves another owner's
    }
  });
```

- It runs after the commit that hides the imp, so no later pass puts the name back.
- It ends within 20 seconds. When it fails, it logs a warning and returns: the hand-over has
  happened. The next pass removes the name.
- It may run twice for one imp, since a repeated answer calls it again.
- On the new host the imp stops being hidden, which `followImps` reports as a new imp, and a pass
  begins.

## What happens when

| In the middle of… | impd is killed                                    | the imp is destroyed                | a new project                          | Tailscale doesn't answer            |
| ----------------- | ------------------------------------------------- | ----------------------------------- | -------------------------------------- | ----------------------------------- |
| taking a name     | the owner is written, so the next pass goes on    | step 5 clears it, then it's removed | the next pass takes the new name first | `failed` has the error; tried again |
| removing a name   | the next pass removes it                          | nothing more                        | nothing                                | tried again                         |
| `releaseName`     | the repeated answer releases it, or the next pass | the same                            | can't happen: the imp is claimed       | a warning; the new host tries again |

No table holds any of this. After a restart, impd reads the owner from Tailscale's own record. So
when the host ID is lost, this host leaves its old names alone, and the operator removes them.

## What an agent reads

The feature declares `readHostInfo`, which answers with `TailnetNamesInfo`. It gives an imp its
tailnet URL through `readUrl`, once that name is live. impd's wiring turns that call into
`listAddresses`, from which the [imps API](./imps-api.md) builds the list of an imp's addresses.
Each entry in `failed` names the imp, the service and what to do: give the imp another project,
remove the other owner's service, or replace the credential. The next pass takes it up.

Turned off, the feature leaves its services on the tailnet as they are, serves no socket, and
`releaseName` returns at once. It has no tables, hooks, stored operations or procedures.

## Behaviour kept and changed

| Behaviour                                       | Here                                                     | Test                                                                                               |
| ----------------------------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| a name of another owner is never taken          | kept                                                     | "it never writes over a service by that name that another owner holds"                             |
| the service is written before it is served      | kept                                                     | "it writes the service before it serves it"                                                        |
| a moving imp keeps its name until the hand-over | kept                                                     | "it keeps a moving imp’s service while the move sends"                                             |
| a name can be served again after an outage      | kept                                                     | "it brings a name back on the pass after an outage ends"                                           |
| a busy imp counts as present                    | kept, with no lock: its row stays until the removal ends | "it keeps the service of an imp while another job holds the imp’s lock"                            |
| the wake proxy serves the sockets               | changed: this folder does, with the proxy's `listen`     | "it serves an imp on the socket of its tailnet service, with the service’s host as the imp’s Host" |
| a moving imp's name answers 404                 | changed: 503 with `Retry-After`, as every other way in   | the builder writes "it answers 503 for a moving imp on its tailnet name"                           |

## Where it strains

- A service that someone makes between step 2 and step 3 can be overwritten, because Tailscale's API
  has no conditional write. The read just before keeps that gap to one request's time.

## Builder decides

- how a pass is queued, and how changes that come together share one
- the shape of the comparison of the three lists

## Done when

The tests are in `services/daemon/src/features/tailnet-names/`. Unless a line names another file,
its test is in `create-tailnet-names.test.ts`.

- [x] "it lets a name go before the hand-over is answered" passes, with a second call after it. The
      order in the hand-over is proven by
      `it takes the name of an imp away before the host that takes the imp hears that it may`.
- [x] "it puts no name back for an imp that was handed over" passes with a pass that began before.
- [x] "it answers 503 for a moving imp on its tailnet name" passes, in
      `serve-tailnet-sockets.test.ts`.
- [x] "it goes on after a kill at each step of taking a name" passes against a fake Tailscale:
      `it goes on after a kill at each step of taking a name: $step`.
- [x] The listed tests that are kept pass against the new folder.
- ~~"it answers at its own tailnet name, which wakes it and goes with it" passes on the test
  tailnet.~~ Struck, for the reason in the feature's
  [list](../../../services/daemon/src/features/tailnet-names/DESIGN.md#done-when).
