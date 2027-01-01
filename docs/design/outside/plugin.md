# Sketch: a plugin that gives each branch an imp

A plugin can keep one preview imp for each open branch with the public API alone. It stores nothing
of its own: what it knows is in the labels of its imps.

The sketch only tests the API. The owner designs the plugin system, with the manifest, the recipe
file and how a plugin is installed and run.

The example plugin is `branch-preview`, for a repo called `quillpad`. When somebody opens the branch
`feature/new-menu`, an imp appears with that code running, at an address of its own. It sleeps when
nobody looks, and is removed with the branch.

## One pass

The plugin compares the branches with its imps, and mends the difference. It runs a pass at its
start, when a branch or one of its imps changes, and every five minutes.

The code on this page is one module, and it imports `@impz/client` alone.

```ts
import { waitForOperation } from '@impz/client';
import type { Imp, ImpClient } from '@impz/client';

interface Branch {
  readonly name: string;
  readonly commit: string;
}

interface PreviewDeps {
  readonly client: ImpClient; // with the plugin's own token
  readonly listBranches: () => Promise<readonly Branch[]>; // throws when the git server fails
  readonly buildKey: (branch: string) => string; // a hash, since a label can't hold "feature/new-menu"
  readonly report: (about: string, error: unknown) => void;

  // NOT_FOUND or TOO_LATE: somebody else, or the work itself, was first
  readonly isTooLate: (error: unknown) => boolean;
}

const MINE = { 'made-by': 'branch-preview', repo: 'quillpad' };

async function runPass(deps: PreviewDeps): Promise<void> {
  const branches = await deps.listBranches(); // an error ends the pass, so it never means "none"
  const imps = await deps.client.imps.list();
  const mine = imps.filter(
    (imp) => imp.labels?.['made-by'] === MINE['made-by'] && imp.labels['repo'] === MINE.repo,
  );

  const wanted = new Map(branches.map((branch) => [deps.buildKey(branch.name), branch]));

  for (const imp of mine.filter((each) => !wanted.has(each.labels?.['branch'] ?? ''))) {
    await removePreview(deps, imp).catch((error: unknown) => deps.report(imp.name, error));
  }

  for (const [key, branch] of wanted) {
    const imp = mine.find((each) => each.labels?.['branch'] === key);
    // one broken branch doesn't stop the others
    await bringUp(deps, key, branch, imp).catch((error: unknown) =>
      deps.report(branch.name, error),
    );
  }
}

async function removePreview(deps: PreviewDeps, imp: Imp) {
  const { client } = deps;

  try {
    // a removal waits for a create that still runs, so end that first
    if (imp.state === 'creating') {
      const works = await client.operations.list({ limit: 1000 }); // the open ones first

      for (const work of works.filter((each) => each.impID === imp.id && each.endedAt === null)) {
        await client.operations.cancel({ id: work.id });
      }
    }

    // with the ID too, so an imp that took the name since is safe
    await client.imps.remove({ name: imp.id, id: imp.id });
  } catch (error) {
    if (!deps.isTooLate(error)) {
      throw error; // else the next pass sees what is left
    }
  }
}
```

## One branch

```ts
async function bringUp(deps: PreviewDeps, key: string, branch: Branch, imp?: Imp) {
  const { client } = deps;

  if (imp === undefined) {
    const made = await client.imps.create({
      name: `preview-${key}`,
      image: 'quillpad-base',
      labels: { ...MINE, branch: key },
      waitSeconds: 25,
    });

    // throws when the create fails, such as for want of memory, so "report" gets that too
    if (made.operationID !== null) {
      await waitForOperation(client, made.operationID);
    }

    return; // its event starts the next pass
  }

  const labels = imp.labels ?? {};

  if (
    imp.state === 'creating' ||
    labels['commit'] === branch.commit ||
    labels['failed'] === branch.commit
  ) {
    return;
  }

  // wakes the imp; the script gives the same end when it runs twice
  const update = await client.run(imp.id, ['/opt/quillpad/update', branch.commit]);

  if (update.code === 0) {
    const service = { name: 'app', argv: ['/opt/quillpad/serve'] };
    await client.services.add({ name: imp.id, service, replace: true });
  }

  // last, so a pass that was cut off does it all again
  await client.imps.update({
    name: imp.id,
    labels: { ...MINE, branch: key, [update.code === 0 ? 'commit' : 'failed']: branch.commit },
  });
}
```

- The label `commit` names the commit that runs, and `failed` the one that didn't build. A new
  commit clears both. An agent that asks why a preview is old reads the label, and then the session
  log.
- The name comes from the branch, so two passes at once can't make two imps: the second create is
  refused with `CONFLICT`. When the imp that has the name isn't the plugin's, the plugin reports it
  and leaves it alone.
- The create has no retry key. A branch that closes and opens again within a day would get the
  answer of the first create, for an imp that is gone.
- The address is in `imps.url`. A request to it wakes the imp, so the plugin manages no sleep.

## What starts a pass

```ts
async function followImps(deps: PreviewDeps, askForPass: () => void, signal: AbortSignal) {
  const { position } = await deps.client.events.snapshot();
  askForPass(); // what happened before the position is in this pass

  for await (const event of await deps.client.events.stream(position, { signal })) {
    if (event.ev === 'Reset') {
      return; // the log was cut, so the caller starts again
    }

    // the plugin's own label changes, a sleep and a wake need no pass
    if (event.ev === 'ImpRemoved' || (event.ev === 'ImpChanged' && event.reason === 'booted')) {
      askForPass();
    }
  }
}
```

The plugin keeps no position. A missed event costs nothing, since each pass reads everything. When
the stream ends, it starts from a new snapshot. `askForPass` runs one pass at a time, and one more
when it was asked during a pass.

## What it may touch

Its token has one grant, so a fault in the plugin reaches its own imps only:

```json
{ "scope": "manage", "on": { "labels": { "made-by": "branch-preview" } } }
```

- A create passes because the new imp has the label. An update that takes the label off is refused,
  because the grant must cover the imp [before and after](../services/access.md#the-decision).
- `imps.list` and the events show only imps that the grant reaches.
- The image must be on the host already. This token may not add one.
- With several hosts, the plugin gets the client of the host that the [controller](./controller.md)
  chose. The plugin places nothing.

## When something happens in the middle

| Event                               | What happens                                                           |
| ----------------------------------- | ---------------------------------------------------------------------- |
| the plugin dies during a pass       | the next start runs a whole pass; an unfinished branch is done again   |
| impd restarts during the update     | the command ends with an error, and the next pass repeats it           |
| the git server fails                | the pass ends, and no imp is removed                                   |
| the branch goes while its imp boots | the next pass cancels the create if it still runs, and removes the imp |
| somebody removes a preview          | the event starts a pass, which makes it again                          |
| the host is out of memory or disk   | `report` gets the refusal with its code; the next pass tries again     |
| the plugin is taken away            | its imps stay asleep, and anyone finds them by the label `made-by`     |

## What the sketch found missing

| The plugin had to                           | impd or the guest agent should                             | Until then                                           |
| ------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------- |
| guess when the app answers                  | say when a service is ready, as a state and an event       | the update script waits until the app answers        |
| send all labels to change one               | nothing: only the plugin writes the labels of its own imps | a label that somebody else adds is lost at an update |
| list and remove its imps one by one to quit | remove all imps with a label in one call                   | the plugin's own clean-up does the same as a pass    |

Readiness serves more than one plugin, so it belongs in impd. The owner decides its shape together
with the other calls that plugins share. No row needs a hook inside impd.

## Left to the owner

- the manifest, the recipe file and the version of the contract that a plugin asks for
- how a plugin gets its token, and whether its reconciler is code or a separate program
- commands that a plugin adds to the CLI, and pages that it adds to the dashboard
- starting a preview from a prepared app, and whether a pool fills ahead of time

## Done when

v9 builds no plugin system, so for v9 only the first line counts: the sketch that type-checks. The
others stay open until the owner has one built.

- [x] The code of this page type-checks against the published client, with no import from impd:
      `scripts/release/check-client-package.sh`
- [ ] "it makes one imp for each branch and removes it with the branch" passes on a test daemon.
- [ ] "it ends in the same place when it is killed at any call of a pass" passes.
- [ ] "it removes nothing when the list of branches fails" passes.
- [ ] "it can't touch an imp without its label" passes with the plugin's token.
- [ ] "it makes a removed preview again" passes with only the event to start the pass.
