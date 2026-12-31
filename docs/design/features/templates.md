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
const copySource = async (request: TemplateRequest, signal: Stop): Promise<Saved | Refused> => {
  const { source, by, name } = request;
  const refusal = await deps.images.checkImage({
    kind: 'template',
    name,
    ref: name,
    by: request.mayPublish,
  });

  if (refusal !== null) {
    return refusal; // before the guest is frozen; publishImage asks all of it again
  }

  // the source is free again once this ends
  return deps.imps.withImp({ id: source, by, signal }, async (held) =>
    held.imp.isBackedUp
      ? held.capture({ kind: 'template', hold: deps.images.newHold, disk: 'synced' })
      : buildRefused(
          'NOT_BACKED_UP',
          'every backup keeps every image, and this imp is left out of backups: make the template from an imp that is created with backups on',
        ),
  );
};

const publishCopy = (request: TemplateRequest, saved: Saved): Promise<Image | Refused> =>
  deps.images.publishImage(saved.files.id, {
    kind: 'template',
    name: request.name,
    ref: request.name,
    digest: deps.buildDigest(), // names this template; no registry knows it
    arch: deps.arch,
    sourceImp: request.source,
    by: request.mayPublish,
  });

// undoes the copy after a cancel
const dropCopy = (saved: Saved) =>
  deps.transact(async (trx) => {
    await deps.files.dropFiles(trx, deps.images.newHold, saved.files.id);

    return null;
  });
```

```ts
export interface TemplateRequest {
  readonly source: ImpID;
  readonly by: Check; // "manage" on the source, with "isCopied"
  readonly name: string;
  readonly mayPublish: HostCheck; // access.checkHost(caller, 'manage')
  readonly startedBy: Owner;
}

export interface TemplateDeps {
  readonly imps: Pick<Imps, 'withImp'>;
  readonly files: Pick<Files, 'dropFiles'>;
  readonly transact: Core['transact'];
  readonly operations: Pick<Core['operations'], 'begin' | 'start' | 'list' | 'follow'>;
  readonly access: Pick<Access, 'checkHost'>;
  readonly images: Pick<Images, 'checkImage' | 'newHold' | 'publishImage'>;
  readonly newID: () => string;
  readonly buildDigest: () => string; // "imp-" and a new ID
  readonly arch: string;
}
```

## One operation for both steps

The caller must not read "succeeded" before the image has its name. So one stored operation covers
the capture and the name.

```ts
// what a caller may do lives in memory, so a cut one is not taken up again
const underWay = new Map<string, TemplateRequest>();

const createTemplate = (request: TemplateRequest) =>
  deps.operations.begin(request.startedBy, async () => {
    const key = deps.newID();
    underWay.set(key, request);

    try {
      const { source, startedBy } = request;
      const work = { input: { key }, key, startedBy, impID: source };
      const stored = await deps.transact((trx) => deps.operations.start(trx, MAKE_TEMPLATE, work));

      return isRefused(stored) ? stored : await waitForImage(stored.operationID);
    } finally {
      underWay.delete(key);
    }
  });
```

- `MAKE_TEMPLATE` has the kind `template.make` and two steps, which find their request in
  `underWay`. `copy` has the restart rule `fail`. It runs `copySource` with its own signal, and its
  undo is `dropCopy`. `publish` is the final step. It runs `publishCopy`, and gives the image as the
  result. A refusal ends either with the refusal's code and message.
- A cancel that comes once `publish` has begun changes nothing, so an operation that says
  "cancelled" has made no image.
- After a kill the operation ends as failed with the code `interrupted`, and the caller asks again.
- `waitForImage` waits with `follow` and `list({ id })` until the operation has ended, and gives its
  result or its error.
- The capture inside it is stored work of the core.

The feature declares that operation, and one procedure, `templates.create`. It has no table, hook,
loop, part, flag or field. The procedure wants `manage` on the source, with `isCopied`, and `manage`
on the host, and answers `Changed<Image>`, with the image as `images.list` shows it. It goes on when
the caller leaves, may be repeated, and is refused for a claimed source. In place of `images.add`
with an `imp` field, clients call this one, and the field goes.

| Refusal                                                          | When                                                   |
| ---------------------------------------------------------------- | ------------------------------------------------------ |
| `CONFLICT`                                                       | the name is an alias, a reserved name, or an image's   |
| `FORBIDDEN`                                                      | the caller doesn't manage the host                     |
| `NOT_BACKED_UP`                                                  | the source is left out of backups                      |
| `DISK_FULL`, `FREEZE_LOST`, `VM_ALIVE`, and those of host memory | as for any [capture](../core/files-and-checkpoints.md) |

## Constraints

- A template is as current as the moment of the capture. A sleeping source is woken for it, and
  stays awake.
- No turn is held while the image is published, so the order is always the imp first, and then the
  images service's own transaction.
- Making a template again under its name replaces it. Imps made from the older one keep their disks.
- A template never replaces an image of another kind, nor the reverse.
- `sourceImp` is the imp's ID. A caller that creates an imp from the template needs `manage` on that
  imp while it exists, and on the host once it is gone or when there is no `sourceImp`. The
  [imps API](./imps-api.md) asks for it, in the check that runs in the create's commit.
- An imp made from a template gets a new identity at its first boot. The imps API sets
  `needsNewIdentity` for every create.
- A template carries no settings, grants, checkpoints or memory of its source.

## Stored source names

A template made on an older host can name its source in place of an ID. The migration that gives
images their rows looks for an imp of that name, in no project, that was made before the template,
and stores its ID. The older host went by the same name, so nobody gains the use of a template. When
there is none, it stores no source, so only one who manages the host may use the template. The same
holds for a template from a backup of the first format, which has the name alone.

## When something arrives in the middle

| Event                                | During the capture                                        | After it, before the name                     |
| ------------------------------------ | --------------------------------------------------------- | --------------------------------------------- |
| impd is killed                       | no files, and the guest thaws by itself                   | the images service drops the files at a start |
| the caller leaves                    | the template is still made                                | the same                                      |
| a cancel                             | the wait for the turn ends; a copy that began is finished | the files go, and the operation is cancelled  |
| the freeze ends before the copy does | `FREEZE_LOST`: ask again                                  |                                               |
| the disk is full                     | `DISK_FULL`, and the guest was not touched                |                                               |
| the source is removed                | waits for the turn                                        | the template is made, and outlives it         |
| the name is taken by another image   |                                                           | `CONFLICT`, and the files go                  |
| the same request again               | a second capture; the later one to publish has the name   | the same                                      |

A caller that lost its answer finds the operation in `operations.list` for the source.

## What stays and what changes

| Behaviour                                        |                                              | Held by the test                  |
| ------------------------------------------------ | -------------------------------------------- | --------------------------------- |
| A sleeping source is woken, then frozen          | kept                                         | `create-impd-templates.test.ts`   |
| An imp left out of backups is refused            | kept                                         | `create-impd-templates.test.ts`   |
| A template and an image never replace each other | kept                                         | `create-impd-templates.test.ts`   |
| Making a template may evict images               | kept, by the images service after a publish  | `create-impd-templates.test.ts`   |
| The source image's OCI config is copied along    | dropped: impd reads it nowhere               | none                              |
| Storage work is joined before the imp is locked  | dropped: a hold keeps the files              | `create-impd-templates.test.ts`   |
| The call answers when the image is there         | changed: with an operation                   | `create-impd-templates.test.ts`   |
| The template stores its source by name           | changed: by ID, so it works in a project too | `require-template-source.test.ts` |

## Builder decides

- the wording of refusals

## Done when

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`, except those in `services/daemon/e2e/`.

- [x] "it makes a template of a sleeping imp, and leaves the imp awake", in
      `impd/create-impd-templates.test.ts`
- [x] "it refuses a name that an image has, before it freezes the guest", in
      `impd/create-impd-templates.test.ts`
- [x] "it says succeeded only once the image has its name", in `impd/create-impd-templates.test.ts`
- [x] A template that was captured and never named leaves no files after a restart:
      `it removes an unpublished template capture after restart` in
      `impd/create-impd-templates.test.ts`
- [x] "it leaves no files after a cancel", with the files read again after the refusal, in
      `impd/create-impd-templates.test.ts`
- [x] An imp made from a template gets an identity of its own:
      `it boots an imp from a template with an identity reset` in
      `impd/create-impd-templates.test.ts` and
      `it copies a running imp into a template whose copies each get their own identity, and keep it across a restart`
      in `services/daemon/e2e/journey-templates.test.ts`
- [x] "it lets a caller limited to a project use a template of an imp in that project", in
      `services/access/require-template-source.test.ts`
- [x] "it gives a stored template with an unknown source to host managers only", in
      `services/access/require-template-source.test.ts`
- [x] "it holds no turn while the image is published", in `impd/create-impd-templates.test.ts`
