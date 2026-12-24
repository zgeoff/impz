# Sketch: a controller over several hosts

This page settles whether a small controller can place, find and move imps on several hosts with the
public API alone. It can. The sketch found [four answers](#what-the-sketch-asked-of-impd) that the
API lacked, and each has its page now.

The sketch tests the API, and isn't the design of the controller. The owner designs that, and the
[last section](#left-to-the-owner) lists what this page leaves open.

The example is a shop called `lanternfish`, with two hosts. Its controller is a client of each: it
has one token for each host, and impd never calls it. When the controller is down, imps run, wake
and serve as before.

## Know what is where

The controller keeps a table of all imps, with the host that listed each one. It fills the table as
[the public API](../core/public-api.md#a-controller-or-a-plugin-that-must-miss-nothing) shows: one
snapshot for each host, then the events after it. An imp needs no host field, because the controller
knows which host it asked. The host's own ID comes from `system.info`.

The table is for choosing and showing. Before the controller changes an imp, it asks the host.

## Place an imp

```ts
interface Host {
  readonly id: string; // hostID of system.info
  readonly client: HostClient; // @impz/client, with a token for this host
}

// the input of a create, with a name, so a lost answer can never leave two
type ImpAsk = FitAsk & { readonly name: string };

interface Placement {
  readonly key: string; // new for each try on a host
  readonly hostID: string;
  readonly ask: ImpAsk;
}

async function placeImp(needs: ControllerNeeds, ask: ImpAsk): Promise<string | null> {
  const answers = await Promise.all(
    needs.hosts.map(async (host) => {
      const fit = await host.client.system.fits(ask).catch(() => null); // a silent host is left out

      return fit?.fits === true ? [{ host, fit }] : [];
    }),
  );

  for (const host of needs.rankHosts(answers.flat())) {
    const placement = { key: needs.buildKey(), hostID: host.id, ask };
    await needs.store.addPlacement(placement); // before the call, so a restart knows of it

    const impID = await finishPlacement(needs, host, placement);

    if (impID !== null) {
      return impID;
    }
  }

  return null; // no host took it
}

// also run at the start, for each placement still in the store
async function finishPlacement(needs: ControllerNeeds, host: Host, placement: Placement) {
  try {
    const made = await host.client.imps.create({
      ...placement.ask,
      retryKey: placement.key,
      waitSeconds: 25,
    });

    // a create always has an operation; this throws when it failed
    const done = await waitForOperation(host.client, made.operationID ?? '');
    await needs.store.endPlacement(placement.key, done.impId);

    return done.impId;
  } catch (error) {
    if (!needs.isHostFull(error)) {
      throw error; // the placement stays in the store, on this host
    }

    await needs.store.endPlacement(placement.key, null);

    return null;
  }
}

interface ControllerNeeds {
  readonly hosts: readonly Host[];
  readonly store: {
    readonly addPlacement: (placement: Placement) => Promise<void>;
    readonly endPlacement: (key: string, impID: string | null) => Promise<void>;
  };
  readonly buildKey: () => string;
  readonly rankHosts: (
    answers: readonly { readonly host: Host; readonly fit: Fit }[],
  ) => readonly Host[];
  // a refusal for want of memory or disk, as an error of the call or of its operation
  readonly isHostFull: (error: unknown) => boolean;
}
```

- Only a host that says it is full sends the controller to the next one. After a lost answer the imp
  may exist, so the controller asks the same host again with the same key.
- A host forgets a key 24 hours after the create ended. A later repeat is refused with `CONFLICT`,
  because the name is taken. The controller then compares the imp with its request.
- A create that fails for another reason stays in the store. A repeat gives the same operation,
  whose error says why, and an agent decides whether to try again under a new key.
- `fits` reserves nothing. Two placements at once may choose one host, and the second is then
  refused and goes on to the next.

## Move an imp, and find it again

Both hosts must trust each other first. `hosts.checkTrust` answers that on each of them, for a
caller who may move only one imp. The move itself is one call to the source, which works alone from
then on:

```ts
await from.client.moves.send({ name: impID, to: `host:${to.id}` });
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

declare function findImp(host: Host, impID: string): Promise<Imp | null>; // null for NOT_FOUND only
declare function readMove(host: Host, impID: string): Promise<MoveStatus | null>;
```

**The hard case is the moment when no host lists the imp.** The source has handed it over and hides
its copy. The target still hides its own until it has heard so. When impd dies on either side, that
moment lasts until it is back. The imp isn't lost, and the source's record says where it goes.

- The controller never treats a missing row as a lost imp. It asks `findMovingImp` first.
- An ID that two hosts list isn't a move, since the receiver hides its copy until it owns the imp.
  It is two imps, such as after a backup was restored on another host. The controller reports it.
- A host that doesn't answer gives no answer, and never "it isn't here".
- `nowhere` changes nothing by itself. The controller reports it with both hosts and the imp's ID.

## When something happens in the middle

| Event                                    | What the controller does                                                                |
| ---------------------------------------- | --------------------------------------------------------------------------------------- |
| it dies before a create is sent          | finds the placement in its store, and sends it                                          |
| it dies after a create is sent           | sends it again with the same key, and gets the same operation                           |
| a host is down during a placement        | keeps the placement for that host; the operator may give it up                          |
| a host is put back from a backup         | gets `Reset`, and reads that host from a new snapshot                                   |
| somebody removes an imp behind its back  | sees the event, and removes the row; it doesn't make the imp again                      |
| two controllers run by mistake           | each may make the same name on another host, and no host can see that; only one may run |
| a host runs an older impd without `fits` | reads `system.features`, and leaves that host out of placement                          |

## What the sketch asked of impd

| The controller has to                       | impd gives it                                                                                             |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| check image and networks on each host       | `system.fits` takes the whole input of a create                                                           |
| rank hosts by their room                    | `system.fits` answers with free memory and disk, also when the imp fits                                   |
| ask after an imp that the source has hidden | `moves.status` takes the ID of an imp that was handed over, and answers for as long as the ticket is kept |
| learn of a move that somebody else started  | an event for each change of a move's phase                                                                |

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

- [ ] The code of this page type-checks against the published client, with no import from impd.
- [ ] "it makes one imp when the answer to a create is lost" passes against two test daemons.
- [ ] "it goes to the next host only when one is full" passes, and a dropped connection stays put.
- [ ] "it finds a moving imp at each point where either impd is killed", and never answers `nowhere`
      once the source keeps its answer.
- [ ] "it reads a host again after its database was put back" passes.
