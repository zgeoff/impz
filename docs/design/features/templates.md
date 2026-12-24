# Making an image from an imp

How does an imp that somebody set up by hand become an image that others are made from?

A template is an [image](../services/images.md) whose files come from an imp's disk. The core copies
the disk, and the images service gives the files a name. This feature joins the two calls, and adds
the rules about the source.

```ts
await client.templates.create({ imp: 'web', name: 'web-ready', waitSeconds: 25 });
// { operationID: 'op_44', state: 'succeeded', result: { names: ['web-ready'], sourceImp: 'imp-31', … }, error: null }
```

```ts
// features/templates
const makeTemplate = async (request: TemplateRequest): Promise<Image | Refused> => {
  const { source, by, name, signal } = request;
  const taken = await needs.images.findImage(name);

  // answers before the guest is frozen; publishImage checks this and every other name again
  if (!isRefused(taken) && taken.kind !== 'template') {
    return buildRefused('CONFLICT', `an image has the name ${name}: pick another`);
  }

  const saved = await needs.imps.withImp({ id: source, by, signal }, async (held) =>
    held.imp.isBackedUp
      ? held.capture({ kind: 'template', hold: needs.images.newHold, disk: 'synced' })
      : buildRefused(
          'NOT_BACKED_UP',
          'every backup keeps every image: turn on backups for this imp',
        ),
  );

  if (isRefused(saved)) {
    return saved;
  }

  // the source is free again
  return needs.images.publishImage(saved.files.id, {
    kind: 'template',
    name,
    ref: name,
    digest: needs.buildDigest(), // names this template; no registry knows it
    arch: needs.arch,
    sourceImp: source,
    by: request.mayPublish,
  });
};
```

```ts
export interface TemplateRequest {
  readonly source: ImpID;
  readonly by: Check; // the caller may manage and copy the source
  readonly name: string;
  readonly mayPublish: ImageCheck; // the caller may make images, asked again in the commit
  readonly signal: Stop; // impd stops, or the operation is cancelled
  readonly startedBy: Owner;
}

export interface TemplateNeeds {
  readonly imps: Pick<Imps, 'withImp'>;
  readonly transact: Core['transact'];
  readonly operations: Pick<Core['operations'], 'start'>;
  readonly newID: () => string;
  readonly images: Pick<Images, 'findImage' | 'newHold' | 'publishImage'>;
  readonly buildDigest: () => string;
  readonly arch: string;
}
```

### One operation for both steps

```ts
// what a caller may do lives in memory, so a cut one is not taken up again
const underWay = new Map<string, TemplateRequest>();

const createTemplate = (request: TemplateRequest) => {
  const key = needs.newID();
  underWay.set(key, request);

  return needs.transact((trx) =>
    needs.operations.start(trx, MAKE_TEMPLATE, {
      input: { key },
      key,
      startedBy: request.startedBy,
    }),
  );
};
```

`MAKE_TEMPLATE` has one step, which runs `makeTemplate` and gives the image as its result. So the
operation says "succeeded" only once the image has its name. The step has the restart rule `fail`:
after a kill the operation ends as `INTERRUPTED`, and the caller asks again. The capture inside it
is stored work of the core, as always.

The feature has no table, hook, loop or part. Its one procedure is `templates.create`. The client
calls that add an image with an `imp` field use it instead, in the same change.

## Constraints

- A template is as current as the moment of the capture. A sleeping source is woken for it, and
  stays awake.
- No turn is held while the image is published, so the order is always the imp first, and then the
  images service's own transaction.
- Making a template again under its name replaces it. Imps made from the older one keep their disks.
- A template never replaces an image of another kind, nor the reverse.
- `sourceImp` is the imp's ID. A caller that creates an imp from the template needs `manage` on that
  imp while it is there, and on the host after. The [imps API](./imps-api.md) asks for it, in the
  check that runs in the create's commit.
- An imp made from a template gets a new identity at its first boot. The imps API sets
  `needsNewIdentity` for an image of this kind.
- A template carries no settings, grants, checkpoints or memory of its source.

## When something arrives in the middle

| Event                                | During the capture                                      | After it, before the name                     |
| ------------------------------------ | ------------------------------------------------------- | --------------------------------------------- |
| impd is killed                       | no files, and the guest thaws by itself                 | the images service drops the files at a start |
| the caller leaves                    | the template is still made                              | the same                                      |
| the freeze ends before the copy does | `FREEZE_LOST`: ask again                                |                                               |
| the disk is full                     | `DISK_FULL`, and the guest was not touched              |                                               |
| the source is removed                | waits for the turn                                      | the template is made, and outlives it         |
| the name is taken by another image   |                                                         | `CONFLICT`, and the files go                  |
| the same request again               | a second capture; the later one to publish has the name | the same                                      |

A caller that lost its answer finds the operation in `operations.list` for the source.

## Where it strains

- **A template has a procedure of its own.** Today `images.add` makes one when it gets an `imp`.
  That procedure belongs to the images service, and a service can't call a feature.

## What stays and what changes

| Behaviour                                        |                                              | Held by the test           |
| ------------------------------------------------ | -------------------------------------------- | -------------------------- |
| A sleeping source is woken, then frozen          | kept                                         | `template-service.test.ts` |
| An imp left out of backups is refused            | kept                                         | `template-service.test.ts` |
| A template and an image never replace each other | kept                                         | `template-service.test.ts` |
| Storage work is joined before the imp is locked  | dropped: a hold keeps the files              | new                        |
| The call answers when the image is there         | changed: with an operation                   | new                        |
| The template stores its source by name           | changed: by ID, so it works in a project too | new                        |

The flag `isBackedUp` can change later. A template that exists then stays, because it was allowed
when it was made.

## Builder decides

- the form of the digest, and the migration of the stored source names

## Done when

- [ ] "it makes a template of a sleeping imp, and leaves the imp awake"
- [ ] "it refuses a name that an image has, before it freezes the guest"
- [ ] "it says succeeded only once the image has its name"
- [ ] "it leaves no files when impd is killed between the capture and the name"
- [ ] "it gives an imp made from a template an identity of its own"
- [ ] "it lets a caller limited to a project use a template of an imp in that project"
- [ ] "it holds no turn while the image is published"
