# Image names and what keeps an image

An image is a set of saved files with a name. This service owns the names, the aliases, the pins and
the eviction of images nobody uses. It also makes the builders, pulls an image inside one, and
writes the image's disk. Builds and templates start elsewhere, then name their files here. An imp
has a disk of its own, so it still starts after its image has lost its name.

The service answers the image calls of the API, except the builds. The templates feature makes the
image when an add names an imp, because a feature's code can't be imported here.

## What keeps the files

Each reason to keep an image is a hold on its files, and the core removes files that nothing holds.
A name is a hold, and so is each caller's pin. An imp holds the files that its disk comes from while
the disk needs them. On XFS the disk is a copy, so the hold ends with the create. On ZFS the disk is
a clone, so the hold lasts until the imp goes or its disk is restored from a checkpoint. An imp made
before version 9 holds its image until the imp goes, on XFS too. Files that wait for a name have a
hold of their own. If impd stops before it writes the name, the next start drops that hold and the
files go.

An alias keeps nothing. It is a row that points at a name, so it follows the name to newer files.

## Names

A name, an alias and `imp-builder` never collide, because a create finds an image by any of them. A
template and a registry image never replace each other. Check a name before the work that makes the
image begins, so nobody waits for a build that can't be published. Publishing checks again in its
own transaction, because another caller can take the name in between.

## Recorded use and eviction

While the disk is over the high mark, eviction drops the image used longest ago. It takes only an
image whose holds are all names, so a pin, an imp, a backup, a move, a fork or a template that waits
for its name keeps the files. It also keeps an image that an imp names, that has an alias, that was
used in the last hour or that is a default.

An eviction checks the last use again in the transaction that drops the names. When you need an
image after you read it, record the use first. The eviction then sees the use and keeps the image,
or it has already dropped the names and your read finds nothing. A builder does this for
`imp-builder` before it boots, because eviction could otherwise take that image during the boot.

A create is the exception. It reads the image and records the use later, in the commit that adds the
imp, so a refused create records no use.

## Images whose files are gone

impd looks for each image's disk at the start and then every minute. It keeps the answer in memory,
because the health warnings must answer at once. Anyone can read the host's health, so the warning
gives only the number of images. `impz info` shows which ones. Someone can remove an image during
the check. Its name goes before its files, so impd reads the names again before it reports a loss.

A create and a fit check look at the disk themselves. They answer `FILES_MISSING` in place of an
error from the clone. Before a builder boots, impd looks at the disk of `imp-builder` too. It
fetches that image again when the disk is gone, because no image can be added or built without it.

## Builders

A builder is a hidden imp with Docker, made for one add or one build and removed when that work
ends, however it ends. The service holds each builder with a claim, so a caller can only remove it.
The claim is stored with the imp. After a kill, the next start finds each builder by its claim and
removes it, and never touches a user's imp that has the same name.

When the caller leaves while its builder is still being made, impd cancels the builder's create. The
create finishes the step under way, such as the boot, and then removes the builder. A create that is
already at its last step ends as usual, and the service then removes the builder itself.

A removal that fails is tried again every 30 seconds, until the builder is gone, its claim has ended
or impd stops. The next start tries again to remove a builder that is still there.

## Done when

The list is in the [images design](../../../../../docs/design/services/images.md#done-when).
