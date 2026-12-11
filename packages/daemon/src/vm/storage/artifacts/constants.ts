export const ARTIFACT_CREATE_KIND = 'artifact-create';
export const OPERATION_HOLDER_PREFIX = 'operation:';

// Every part an artifact's manifest can name. `zfs-stream` is a full `zfs send` of a move-disk
// artifact's `@base`, which a move between two ZFS hosts carries in place of its `disk`; it has no
// file of its own.
export const PART_NAMES = ['disk', 'vmstate', 'mem', 'zfs-stream'] as const;

// A create stages its files under `new-` and its operation's ID, and a fetch stages each artifact
// under `fetch-`, its operation's ID and the artifact's ID.
export const CREATE_STAGE_PREFIX = 'new-';
export const FETCH_STAGE_PREFIX = 'fetch-';

// the folder of the artifacts folder where a destroyed imp's pinned checkpoints of the legacy layout
// are kept, so no artifact takes this name
export const RETIRED_DIRECTORY = 'retired';
export const MANIFEST_MEDIA_TYPE = 'application/vnd.oci.image.manifest.v1+json';
export const CONFIG_MEDIA_TYPE = 'application/vnd.impz.artifact.config.v1+json';
