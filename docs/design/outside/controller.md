# Sketch: a controller over several hosts

A small controller can place, find and move imps on several hosts with the public API alone. The
sketch found [four answers](#what-the-sketch-asked-of-impd) that the API lacked, and the design has
them now.

The sketch only tests the API. The owner designs the controller, and the
[last section](#left-to-the-owner) lists what this page leaves open.

The example is a shop called `lanternfish`, with two hosts. Its controller is a client of each: it
has one token for each host, and impd never calls it. When the controller is down, imps run, wake
and serve as before.

## Know what is where

The controller keeps a table of all imps, with the host that listed each one. It fills the table as
[the public API](../core/public-api.md#a-controller-or-a-plugin-that-must-miss-nothing) shows: one
snapshot for each host, then the events after it. An imp needs no host field, because the controller
knows which host it asked. The host's own ID comes from `moves.issuer` in `system.info`. When
`missing` lists `moves` there, the controller asks again.

The controller uses the table to choose and to show. Before it changes an imp, it asks the host.

## Place an imp

The code on this page is one module, and it imports `@impz/client` alone.

```ts
import { ORPCError, waitForOperation } from '@impz/client';
import type { ImpClient } from '@impz/client';

type FitInput = Parameters<ImpClient['system']['fits']>[0];
type Fit = Awaited<ReturnType<ImpClient['system']['fits']>>;

interface Host {
  readonly id: string; // what follows `host:` in moves.issuer of system.info
  readonly client: ImpClient; // with a token for this host
}

// with a name, so the controller can look for the imp after a lost answer
type ImpAsk = FitInput & { readonly name: string };

interface Placement {
  readonly key: string; // new for each try on a host
  readonly hostID: string;
  readonly ask: ImpAsk;
  readonly addedAtMs: number;
}

async function placeImp(deps: ControllerDeps, ask: ImpAsk): Promise<string | null> {
  const fits = await Promise.all(
    deps.hosts.map(async (host) => ({
      host,
      fit: await host.client.system.fits(ask).catch(() => null), // a silent host is left out
    })),
  );

  for (const host of deps.rankHosts(fits)) {
    const placement = { key: deps.buildKey(), hostID: host.id, ask, addedAtMs: deps.nowMs() };
    await deps.store.addPlacement(placement); // before the call, so a restart knows of it

    const outcome = await finishPlacement(deps, host, placement);

    if (outcome !== 'full') {
      return outcome;
    }
  }

  return null; // every host that fits said that it is full
}

const KEY_LIFE_MS = 24 * 60 * 60 * 1000;

// Also run at the start, for each placement still in the store. Gives the ID of the imp.
async function finishPlacement(deps: ControllerDeps, host: Host, placement: Placement) {
  if (deps.nowMs() - placement.addedAtMs > KEY_LIFE_MS) {
    throw new Error('this placement is too old to send again'); // a person or an agent looks
  }

  try {
    const made = await host.client.imps.create({
      ...placement.ask,
      retryKey: placement.key,
      waitSeconds: 25,
    });

    if (made.operationID === null) {
      throw new Error('a create always stores an operation');
    }

    const done = await waitForOperation(host.client, made.operationID); // throws when it failed

    if (done.impID === null) {
      throw new Error('the operation of a create names its imp');
    }

    await deps.store.endPlacement(placement.key, done.impID);

    return done.impID;
  } catch (error) {
    if (!deps.isHostFull(error)) {
      throw error; // the placement stays in the store, on this host
    }

    await deps.store.endPlacement(placement.key, null);

    return 'full' as const;
  }
}

interface ControllerDeps {
  readonly hosts: readonly Host[];
  readonly store: {
    readonly addPlacement: (placement: Placement) => Promise<void>;
    readonly endPlacement: (key: string, impID: string | null) => Promise<void>;
  };
  readonly buildKey: () => string;
  readonly nowMs: () => number;

  // only hosts that answered and that fit, the best one first
  readonly rankHosts: (
    fits: readonly { readonly host: Host; readonly fit: Fit | null }[],
  ) => readonly Host[];

  // a refusal for want of memory or disk, as an error of the call or of its operation
  readonly isHostFull: (error: unknown) => boolean;
}
```

- The controller goes to the next host only when one says that it is full. After a lost answer the
  imp may exist, so the controller asks the same host again with the same key.
- A host forgets a key 24 hours after the create ended. So the controller never sends a placement
  that is older than that. It looks for the name on that host, compares the imp that it finds with
  the request, and ends the placement when they match. When no imp has the name, it reports the
  placement, because the imp may have been renamed.
- A create that fails for another reason stays in the store. A repeat gives the same operation,
  whose error says why, and an agent decides whether to try again under a new key.
- `fits` reserves nothing. Two placements at once may choose the same host, and the second is then
  refused and goes on to the next.

## Move an imp, and find it again

Both hosts must trust each other first. `hosts.checkTrust` answers that on each of them, for a
caller who may move only one imp. The move itself is one call to the source, which works alone from
then on:

```ts
const sendImp = (from: Host, to: Host, impID: string) =>
  from.client.moves.send({ name: impID, to: `host:${to.id}` });
```

The controller stores that it wants the move before this call. After a lost answer or a restart it
never sends again before it has read where the imp is:

```ts
type Whereabouts = 'at the target' | 'on its way' | 'at the source' | 'nowhere';

async function findMovingImp(from: Host, to: Host, impID: string): Promise<Whereabouts> {
  if ((await findImp(to, impID)) !== null) {
    return 'at the target';
  }

  const status = await readMove(from, impID); // the newest ticket; null when there never was one

  if (status?.isOpen === true) {
    return 'on its way'; // also when the source has handed it over and hides it
  }

  if ((await findImp(from, impID)) !== null) {
    return 'at the source';
  }

  // it may have arrived between the two reads
  return (await findImp(to, impID)) === null ? 'nowhere' : 'at the target';
}

const findImp = (host: Host, impID: string) => orNull(host.client.imps.get({ name: impID }));
const readMove = (host: Host, impID: string) => orNull(host.client.moves.status({ id: impID }));

// null for NOT_FOUND, and any other error goes on to the caller
async function orNull<T>(answer: Promise<T>): Promise<T | null> {
  try {
    return await answer;
  } catch (error) {
    if (error instanceof ORPCError && error.code === 'NOT_FOUND') {
      return null;
    }

    throw error;
  }
}
```

**The hard case is the moment when no host lists the imp.** The source has handed it over and hides
its copy. The target still hides its own until it has heard so. When impd dies on either side, that
moment lasts until it is back. The imp isn't lost, and the source's record says where it goes.

- The controller never treats a missing row as a lost imp. It asks `findMovingImp` first.
- An ID that two hosts list isn't a move, since the receiver hides its copy until it owns the imp.
  It is two imps, such as after a backup was restored on another host. The controller reports it.
- When a host doesn't answer, the controller never takes that as "it isn't here".
- `nowhere` changes nothing by itself. The controller reports it with both hosts and the imp's ID.

## When something happens in the middle

| Event                                   | What the controller does                                                                |
| --------------------------------------- | --------------------------------------------------------------------------------------- |
| it dies before a create is sent         | finds the placement in its store, and sends it                                          |
| it dies after a create is sent          | sends it again with the same key, and gets the same operation                           |
| a host is down during a placement       | keeps the placement for that host; the operator may give it up                          |
| a host is put back from a backup        | gets `Reset`, and reads that host from a new snapshot                                   |
| somebody removes an imp behind its back | sees the event, and removes the row; it doesn't make the imp again                      |
| two controllers run by mistake          | each may make the same name on another host, and no host can see that; only one may run |

## What the sketch asked of impd

| The controller has to                       | impd gives it                                                                                             |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| check image and networks on each host       | `system.fits` takes the whole input of a create                                                           |
| rank hosts by their room                    | `system.fits` answers with free memory and disk, also when the imp fits                                   |
| ask after an imp that the source has hidden | `moves.status` takes the ID of an imp that was handed over, and answers for as long as the ticket is kept |
| learn of a move that somebody else started  | the events `MoveStarted` and `MoveAborted`, then the imp's removal here and its arrival there             |

None of these needs a call into the controller or a hook in impd.
[The public API](../core/public-api.md) has the first two, and [moves](../features/moves.md) the
others.

## Left to the owner

- who counts as the owner of an imp when two hosts disagree, and what declares a host lost
- draining a host, and bringing back the imps of a lost one with the same IDs
- users, projects and quotas over several hosts, and whether the controller issues tokens
- jobs, schedules, environments and running the reconcilers of [plugins](./plugin.md)
- pools of ready imps, and which side fills them
- the ranking rule, and where the placement library lives; the CLI and the controller share it

## Done when

v9 builds no controller, so for v9 only the first line counts: the sketch that type-checks. The
others stay open until the owner has one built.

- [x] The code of this page type-checks against the published client, with no import from impd:
      `scripts/release/check-client-package.sh`
- [ ] "it reports an old placement whose name is gone, and sends nothing" passes.
- [ ] "it makes one imp when the answer to a create is lost" passes against two test daemons.
- [ ] "it goes to the next host only when one is full" passes, and a dropped connection stays put.
- [ ] "it finds a moving imp at each point where either impd is killed", and never answers `nowhere`
      for as long as the ticket is kept.
- [ ] "it reads a host again after its database was put back" passes.
