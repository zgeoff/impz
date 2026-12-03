# Images

Any OCI image can be an imp. impd turns each image into one sparse ext4 file, once per image ID, and
every disk made from it is a clone of that file ([storage](./storage.md)). The guest boots its agent
from a separate system drive, so the image needs nothing of impz in it. To add, build or make an
image, see the [images guide](../../guides/images.md).

## From an OCI image to a disk

1. impd gets the image: a pull for an add, or a BuildKit build of an uploaded context or a host
   directory.
2. It creates a container from the image in the builder imp ([where builds run](#where-builds-run))
   and streams its filesystem as a tar into a file in a staging directory, counting bytes and
   entries against the limits as it goes.
3. It appends the image's config, its environment, working directory and user, to the tar as
   `/etc/imp/image.json`, where the agent reads it as the default for every exec and service.
4. It writes the tar into a sparse ext4 file with `mke2fs -d`, with room to spare. ext4 keeps the
   owners, modes and file capabilities the tar's headers hold, and impd unpacks no tree and needs no
   privilege to set them. impd puts the file in place in `artifacts/<artifact ID>/`: a staged
   directory renamed into place on XFS, or a dataset with a base snapshot renamed into place on ZFS.
   A crash during a build leaves only a staged name, which the next start removes. An image that a
   host held before the migration keeps its files in `images/<hex of its digest>/`.

Two names for the same artifact share one file. Each imp records the digest of the file its disk was
cloned from, so an add that points a name at a new digest leaves the lineage of the older imps as it
was. A fork, a backup and a move carry that digest to the imp they make. A backup or a move from an
impd that predates the digest lands the imp with the digest of its image. When a host has no image
at all, impd adds Ubuntu as a default in the background, and the health check reports ready once
that finishes, whether it worked or not.

## Guest architecture

Every image row records the architecture of its guests, `x86_64` or `arm64`. An image built from a
builder imp or from an imp's disk takes the host's architecture. impd records the platform that
oci-fetch resolved for the builder image, and exports the platform manifest whose config it read, by
that manifest's digest, so a tag that moves in between changes nothing. The row's digest is that
manifest's digest, never the index that held it. An image that `impz image add` pulls through an
index takes the digest of the platform manifest the builder's engine reports for the builder's
platform. When the engine cannot read the manifest, the row keeps the hash of the exported tree. An
image whose architecture impd does not boot, such as `386`, is refused. A row from before
architectures reads as `x86_64`, because only x86_64 hosts built images then.

impd refuses an imp create from an image whose architecture differs from the host's. A wake checks
the architecture of the image the imp's disk came from, found by the imp's own digest, so an image
row that has since moved to another digest changes nothing. A snapshot also records the architecture
of the VM that wrote it. A move, a backup restore or any other import of an image of another
architecture is refused, with a message that names both architectures: a move's header carries the
architecture, an older sender's reads as `x86_64`, and the receiver refuses before it reads the
rootfs. impd maps `process.arch` of the host to the host's architecture: `x64` is `x86_64`. The API
shows each image's `arch` and the host's `guestArch` in `system.info`.

## Where builds run

A build or a pull runs in a builder imp: a throwaway imp from a builder image, under the `public`
egress policy ([egress](../network/egress.md#public)), which impd destroys when the work ends, and
at start if a stop cut it short. A `RUN` step, a pull and the build frontend's fetch then reach the
internet only, never the host, impd, other imps, the tailnet or private networks. The governor and
the disk budget admit a builder as any imp, and a refusal fails the build rather than fall back to
the host. impd streams the builder's export out of the guest into the same staged tar every add
uses. impd keeps that tar in the image's staging directory or dataset, so the start that removes a
leftover stage removes its tar too. impd computes the image's digest itself, so no engine on the
host reads what the build made. impd owns each builder: it refuses every call on a builder except a
removal, never puts one to sleep in the background, and leaves builders out of backups.

impd fetches the builder image itself, with no Docker engine. oci-fetch, a Go program in imp-host,
reads the image set in `IMP_BUILD_IMAGE` from its registry, picks the host's platform from a
multi-platform index, and writes the image's tree as one tar, with each layer's deletions applied.
impd streams that tar into the same staged file, under the same limits, as a builder's export, and
keys the rootfs by the image's manifest digest. impd passes oci-fetch no other reference, so a
client cannot steer what the host fetches. No build engine runs on the host.

impd checks the build's input on the host before any build step runs. It parses the Dockerfile with
a port of the pinned frontend's parser and refuses what the engine would fetch on its own, such as
an `ADD` from a URL or a git remote, a variable in `FROM`, and `ONBUILD`. It pins every image the
Dockerfile names to its registry digest, then builds a rewritten copy of the context with the pinned
frontend, so a Dockerfile cannot choose the frontend BuildKit runs. To pin them, impd pulls the
named images in the builder before the build. These checks reject input and isolate nothing. The
builder isolates the build.

## Image aliases

An alias is a second name that points at one image row, kept in its own table beside the images. A
name that an imp create, a restore or a checkpoint fork gives resolves in this order: an image of
that name, then an alias of that name, else not found. Only an image name can be an alias's target,
never another alias, so a lookup follows one step. impd resolves a name once per request and passes
the image record on, because a name resolved twice could name two images when an alias moves in
between. An imp therefore keeps the image it was created from, and a moved alias changes only the
imps made after it.

Alias names and image names never overlap, because a client must not get a different image for one
name depending on which table answers. Every write that creates an image row checks the alias table
in the same transaction as the insert, so an alias set during a long build makes the build fail
instead of shadowing the new image. An alias set checks the image table in the same statement as its
write.

An alias keeps its image from removal:

- Eviction never picks an image that an alias points at, however old or idle it is. The statement
  that removes an unused image also checks the alias table, so an alias set between eviction's pick
  and its delete keeps the image.
- `images.delete` refuses an aliased image and names each alias. The alias table's foreign key to
  the image has no cascade, so a delete that races an alias set fails on the key and gets the same
  answer.

Resolving an alias reads the target and records its use in one statement, so an eviction either sees
the use and keeps the image, or removed the image first and the lookup finds nothing. Setting or
moving an alias leaves the target's last use alone. An alias belongs to one host: a move or a
restore carries the image and no alias, and an import treats an alias name as a taken name.

## Template images

A template image is an image made from an imp's disk. impd freezes the guest as for a checkpoint and
clones the disk into a new artifact of the kind `template`, so impd never runs Docker for it. Imps
are made from it as from any image. Each copy's first boot gets a new machine-id and new SSH host
keys, because every copy would otherwise share the source's. On ZFS the template is a clone of the
source's disk and its imps clones of the template, so any of them can go in any order, and the
reclaim frees blocks once the last user is gone. A backup carries template images like any image,
and a restore of every imp brings back each template too, since one cannot be pulled again. A boot
template is unrelated ([boot templates](../lifecycle/boot-templates.md)).
