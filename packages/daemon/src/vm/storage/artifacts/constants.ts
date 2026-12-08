export const ARTIFACT_CREATE_KIND = 'artifact-create';
export const OPERATION_HOLDER_PREFIX = 'operation:';

// A create stages its files under `new-` and its operation's ID, and a fetch stages each artifact
// under `fetch-`, its operation's ID and the artifact's ID.
export const CREATE_STAGE_PREFIX = 'new-';
export const FETCH_STAGE_PREFIX = 'fetch-';

// the folder of the artifacts folder where a destroyed imp's pinned checkpoints of the legacy layout
// are kept, so no artifact takes this name
export const RETIRED_DIRECTORY = 'retired';
export const MANIFEST_MEDIA_TYPE = 'application/vnd.oci.image.manifest.v1+json';
export const CONFIG_MEDIA_TYPE = 'application/vnd.impz.artifact.config.v1+json';
