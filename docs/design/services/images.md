# Which images are here, and what keeps each one

Making an imp needs an image, and making an image needs an imp. To keep the code for each out of the
other, an image is [saved files](../core/files-and-checkpoints.md) that somebody gave a name. The
core knows saved files and imps, and this service knows names, where an image came from, and the
helper imps that make one.

## The call

```ts
const image = await images.findImage('web-base');
// { files: 'fil_7k2…', names: ['web-base'], aliases: ['stable'], arch: 'amd64', … }
// or refused: NOT_FOUND "no image web-base"
```

The types are in [`contract/services/images.ts`](../contract/services/images.ts). `findImage` only
reads. `recordUse` runs in the `also` of the create that uses the image, so the use commits with the
imp or not at all.

| Who uses it                                            | For what                                                                     |
| ------------------------------------------------------ | ---------------------------------------------------------------------------- |
| [`features/imps-api`](../features/imps-api.md)         | `findImage` and `recordUse` for a create                                     |
| [`features/image-builds`](../features/image-builds.md) | `checkImage`, and `withHelper`, whose helper also writes and names the image |
| [`features/templates`](../features/templates.md)       | `newHold` for the capture, `publishImage`                                    |
| [`features/backups`](../features/backups.md)           | `hostPart`: images and templates, for a backup of the whole host             |

A fork, a move and a restored imp copy files, and need no image. The service also has the API's own
procedures: add from a registry, list, remove, alias and pin.

## What keeps an image

| Reason                            | Kept as                                                          | Ends when                                            |
| --------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------- |
| a name                            | a hold with the name as its label, so a name points at one image | it is removed, moves to newer files, or is evicted   |
| a pin                             | a hold for each caller who pinned                                | someone who may pin it unpins, or the last name goes |
| being made                        | `newHold`                                                        | it is published, or impd starts again                |
| an imp whose disk needs the files | the core's own hold                                              | the imp's disk no longer needs them                  |

- **An alias keeps nothing.** It is a row of this service, from the alias to a name, so it follows
  the name to newer files by itself. A name with an alias can't be removed.
- **An imp may outlive its image.** It keeps the name and the digest it was made from. Its disk is
  its own, or the core holds what the disk needs.
- **An unpin drops every pin.** It drops only the caller's own when the files also have a name that
  the caller may not pin.
- **The digest isn't the digest of the files.** It names the registry's manifest, so it never goes
  into `NewFiles.digest`, which the core checks against what it wrote.

## Publishing

The files exist first, under `newHold`. One transaction then makes them an image.

```ts
const publish = core.transact(async (trx) => {
  const no = await checkName(trx, image); // the caller, the reserved name, an alias, the other kind

  if (no !== null) {
    return no;
  }

  const name = { ...names, label: image.name };
  await core.files.dropFiles(trx, name); // from the image that had the name
  const held = await core.files.holdFiles(trx, files, name);

  if (held !== null) {
    return held;
  }

  await core.files.dropFiles(trx, newHold, files);

  return putRow(trx, files, image);
});
```

- A cut before the transaction leaves files that only `newHold` keeps. At the next start,
  `afterImps` drops that hold, once cut captures have ended and before any call is answered, and the
  core removes the files.
- A refusal drops the hold in a transaction of its own.
- Adding the same digest again makes new files. Only `hostPart` reuses files by their digest: an
  image that is here gains a name, and its disk isn't fetched.
- When `hostPart` finds the name taken by other content, it uses the first 22 characters of the name
  and the start of the digest. When that is taken too, it refuses with CONFLICT.

## Helper imps

A pull or a build runs in an imp of its own, never on the host. This service makes that imp, and is
the only one that can touch it. Adds use it inside the service, and
[`features/image-builds`](../features/image-builds.md) uses it through `withHelper`.

```ts
export interface HelperRequest {
  readonly image: string; // the image being made: its name takes the place in the memory queue
  readonly signal: Stop; // the client left, or impd stops
}

export interface Helper {
  readonly name: string;

  // runs a command in the helper, and waits for its exit
  readonly exec: (argv: readonly string[], options: HelperRunOptions) => Promise<HelperRun>;

  // exports the image that a build left in the helper, and publishes it
  readonly writeImage: (
    image: Pick<NewImage, 'name' | 'ref' | 'by'>,
    signal: Stop,
  ) => Promise<Image | Refused>;
}

// An imp that lives as long as the work, and that only the work can reach.
export type WithHelper = <T>(
  request: HelperRequest,
  work: (helper: Helper) => Promise<T | Refused>,
) => Promise<T | Refused>;
```

`createImp` gets a claim from its first commit, with a fresh key, `ownerMay: 'run'` and
`isHidden: true`. `chargeAs` is the name of the image, and `by` is `'impd'`. Because of the claim,
nobody else can start, open or stop a helper, and other features leave a hidden imp out. Its policy,
`public`, comes from [network policy](./network-policy.md) through the feature list.

`withHelper` runs the work once Docker answers in the helper, and refuses when it hasn't within a
minute. It removes the helper when the work ends, however it ends. When that fails, the work's
result still stands. Every 30 s, a timer takes each imp whose claim `readKey` knows and whose key
isn't `live`, tries for its turn, and removes it.

`live` holds the keys of the work under way. After a start it is empty, so `recover` removes every
helper that is left, within the [limits on a start](../core/start-and-stop.md#limits-on-a-start).
When a kill cut the create of a helper, the core finishes the create, and then `recover` runs. A
helper is found by its claim, so an imp of a user that has the same name is never touched.

The image that helpers boot from, `imp-builder`, is fetched on the host by `oci-fetch`, the one path
that needs no helper. Its callers share one fetch, which has 10 minutes. A caller that leaves
doesn't end it.

## Constraints

- `isReady` turns true when the default image is there or has failed.
- `checkFit` answers `NOT_FOUND` for an image that isn't here. For an image whose files are gone, it
  answers `FILES_MISSING`, and so does a create. `listWarnings` gives one `FILES_MISSING` with the
  number of such images, because a [warning](../features/host-upkeep.md) names no image.
  `system.info` names them.
- `by` gets the name and the ref that the caller asked for, and the image that has the name now.
- `recordUse` and an eviction each run in one transaction. Either the eviction sees the use, or it
  has taken the image and the create is refused with NOT_FOUND.
- `createImp` takes the hold on the files it clones, or refuses because they are gone. The caller
  then finds the image again.
- A name, an alias and `imp-builder` never collide, in any call that takes a name from a caller.
- An image never replaces a template of its name, nor a template an image.
- The name is checked before the pull or the build begins, and again in `publishImage`. `by` runs
  once the helper is ready, right before the pull, and again there.
- A registry on the host or given as an IP address is refused before a helper boots.
- A name that an imp was made from can't be removed. The answer names the imps and the aliases. A
  removal needs `manage` on the host, so its caller may see them all.
- Removing the last name removes the pins.
- Eviction drops the image used longest ago, while the disk is over the high mark and until it is
  under the low one. It keeps an image that was used in the last hour, that has a pin or an alias,
  that an imp names, that is a template, or that is a default. It runs a minute after its last timed
  pass ended, because imp disks and sleeps fill the disk with no call to this service. It also runs
  after each add and build, even a failed one, and after each publish. It is off until both marks
  are set. The hour and the rules are today's.
- When the disk is over the high mark and no image is left that may go, eviction logs one warning.
- With no name given, the image is the configured default, then `ubuntu`. Either may be an alias.
- An image whose architecture isn't the host's is refused when it is added, when it is brought back,
  and in `beforeStart` for an imp made from it. The code is `WRONG_ARCH`, which `hookCodes` has for
  a start.
- Room for an export grows with it, through `growRoom`. The limits stay 8192 MiB and one million
  files.

## Today's behaviour

| Behaviour                                            | Here                                       | The test that holds it                                                                                        |
| ---------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| Leftover helpers go at start, and never a user's imp | kept                                       | `create-builders.test.ts`                                                                                     |
| A helper takes the memory priority of its image      | kept, as `chargeAs`                        | `create-image-adds.test.ts`                                                                                   |
| Moving a name moves its aliases                      | kept                                       | "#updateImageAlias moving an alias changes later creates and leaves existing imps"                            |
| A refused create records no use                      | kept: the use commits with the imp         | "#resolveCallerImage reads the image an alias names, and records no use"                                      |
| An alias is a tag on the files                       | changed: a row that points at a name       | the alias tests of `create-image-service.test.ts`                                                             |
| Every imp holds its image's files                    | changed: only when its disk needs them     | "#publishImage keeps the files that it replaced on ZFS until the last imp whose disk is a clone of them goes" |
| Storage calls image code to write the disk           | dropped: the maker writes the staged files | `write-tar-rootfs.test.ts`                                                                                    |

## When something happens in the middle

| Event              | While a helper works                                                                                    | While files are written             | After they are published                        |
| ------------------ | ------------------------------------------------------------------------------------------------------- | ----------------------------------- | ----------------------------------------------- |
| impd is killed     | the add is lost, and the start removes the helper                                                       | the core drops the staging folder   | the image is there                              |
| the client leaves  | `signal` ends the work, and the helper goes                                                             | the same                            | the image stays                                 |
| the disk is full   | the pull fails in the helper's own disk                                                                 | `growRoom` throws, and the files go | the next pass evicts what may go                |
| impd stops         | `signal` ends the work. A helper that is still there may be put to sleep, and the next start removes it | the same                            | nothing                                         |
| the same add twice | two helpers; the later one to publish gets the name                                                     | the same                            | the older files go when nothing else holds them |

An add isn't stored work: a caller whose add was cut adds again.

## What holds each boundary

| Boundary                                 | Held by                                                                                  | What that can't see                               |
| ---------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Only this service holds a helper's claim | a type: nobody else can build its token. A build reaches the guest through `Helper.exec` | nothing known                                     |
| Every helper is settled after a crash    | a type: `openClaims` wants `recover`                                                     | whether the removal works; the timer repeats it   |
| A name points at one image               | the core: a holder uses each label once                                                  | nothing known                                     |
| Another feature can't publish by hand    | a type: names are holds of this service                                                  | a feature that keeps files and gives them no name |

## Builder decides

- the columns of the image rows and the alias rows, and the migration from tags and holders
- how the tar becomes an ext4 disk: that code moves as it is
- the folder layout for adds, names, helpers and eviction

## Designer's calls and assumptions

- "In use" has one meaning, for removal and eviction: an imp's `imageName` names it.
- Eviction removes files, then measures the disk again. It uses the clean-up and the reading of room
  that [saved files](../core/files-and-checkpoints.md) owns: `files.sweep` and `files.readDiskUse`.
- The first image is fetched after everything else has started, and impd says it is ready once that
  fetch has ended or failed. [Start and stop](../core/start-and-stop.md) owns the order.

## Accepted risks

- When an image has gone, impd no longer knows the architecture of the imps made from it. It matters
  only for a data folder that moved to another kind of host, where the boot itself fails and says
  so.

## Build steps

1. Put names, pins and image rows behind `Images`, over today's tables, changing nothing.
2. Make helpers through `createImp` with a claim. Stop reading the builder kind at
   [conversion](../plan.md#12-claims). Leave its column in place until step 18.
3. Write disks through `createFiles` and `publishImage`. Delete the call from storage into image
   code.
4. Turn alias tags into rows, and stop holding files for imps whose disk doesn't need them.

## Done when

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`.

- [x] Files and their name are published in one commit, and dropped when the name is refused:
      `#publishImage replaces a name and its hold together and keeps it across recovery` and
      `#publishImage releases the unpublished hold if an alias takes the name` in
      `impd/create-image-service.test.ts`
- [x] The files of an image that was cut before it got its name are dropped at the next start:
      `#afterImps releases files whose publication was interrupted while transferring the name` in
      `impd/create-image-service.test.ts`
- [x] The files of a template whose capture ended are dropped at the start:
      `it removes an unpublished template capture after restart` in
      `impd/create-impd-templates.test.ts`
- [x] impd says that an image's files are gone, in the warnings and in the refusal of a create:
      `it says from the start that an image's files are gone, in the health warnings`,
      `it says within a minute that a running host's image lost its files` and
      `it refuses a create from an image whose files are gone, and says that they're gone` in
      `impd/create-image-service.test.ts`
- [x] A helper that a kill left is removed, and a user's imp of the same name stays:
      `it removes a builder cut $moment of $kind $name as $state, and keeps a user imp of the same name`
      in `services/images/builders/create-builders.test.ts`
- [x] Removing a helper that would not go is tried again:
      `it removes a builder that survived its removal on a later retry` and
      `it retries the removal of a leftover builder that survives it at start` in
      `services/images/builders/create-builders.test.ts`
- [x] It ends the helper when the client leaves, also while the helper boots:
      `it ends the helper when the client leaves while its disk is copied`,
      `it ends the helper when the client leaves while the helper boots`,
      `it ends the helper when the client leaves too late to cancel its create` and
      `it ends the helper when the client leaves while Docker starts in it` in
      `services/images/builders/create-builders.test.ts`, and
      `it ends the pull in the builder, and the builder, when the client goes` in
      `services/images/adds/create-image-adds.test.ts`
- [x] An alias moves with its name:
      `#publishImage replaces a name and its hold together and keeps it across recovery` in
      `impd/create-image-service.test.ts`
- [x] A name that an alias, a template or `imp-builder` has is refused before any helper boots:
      `#addImage refuses the name $taken, which $holder has, before any builder boots` and
      `#runContextBuild refuses the name $taken, which $holder has, before any builder boots` in
      `impd/create-image-service.test.ts`
- [x] The use of an image is recorded in the commit of the create, and none for a refused one:
      `it records the use of an image in the commit of the create` and
      `it records no use of an image for a create that its own commit refuses` in
      `impd/create-image-service.test.ts`
- [x] A restore gives a known digest a second name, and writes no files:
      `it gives a known digest a second name, and writes no files` in
      `services/images/create-images-host-part.test.ts`
- [x] An imp keeps the files of its image only while its disk needs them:
      `#publishImage keeps the files that it replaced on ZFS until the last imp whose disk is a clone of them goes`
      and
      `#publishImage lets the files that it replaced go on XFS, where the disk of an imp is a copy of them`
      in `impd/create-image-service.test.ts`
- [x] An imp whose image has gone starts: `it starts an imp whose image has gone` and
      `it starts an imp after its image's files are gone` in `impd/create-image-service.test.ts`
