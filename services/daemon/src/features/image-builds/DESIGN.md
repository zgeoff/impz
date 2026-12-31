# Building an image from a Dockerfile

A build runs in a builder, a helper imp that the images service makes and removes. Nothing from the
Dockerfile runs on the host. The feature reads the Dockerfile, runs Docker in the builder and
reports progress. The images service writes the disk and names the image.

impd reads the Dockerfile before a builder boots, so one that it refuses costs no VM. Docker finds
the other mistakes, such as an instruction that doesn't exist. impd asks the builder's engine for
each outside image once, and pins the image by its registry digest. A tag that moves during the
build therefore changes nothing. impd refuses an image with an `ONBUILD` trigger, because it can't
check what the trigger runs.

A build ends with its caller. It isn't a stored operation, so impd has nothing to finish after a
restart. The build slots and the list of builds are in memory for the same reason. Uploads and
builds share the slots, so impd refuses a caller before it sends its folder.

impd checks the caller's rights again once the builder has booted, and once more as it names the
image, because a token can be removed during a build.

The [page of the feature](../../../../../docs/design/features/image-builds.md) holds the refusals,
what happens when something arrives in the middle, and what is still open.
