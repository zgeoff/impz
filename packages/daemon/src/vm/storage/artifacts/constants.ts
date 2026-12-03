export const ARTIFACT_CREATE_KIND = 'artifact-create';
export const OPERATION_HOLDER_PREFIX = 'operation:';

// A create stages its files under `new-` and its operation's ID, and a fetch stages each artifact
// under `fetch-`, its operation's ID and the artifact's ID.
export const CREATE_STAGE_PREFIX = 'new-';
export const FETCH_STAGE_PREFIX = 'fetch-';
