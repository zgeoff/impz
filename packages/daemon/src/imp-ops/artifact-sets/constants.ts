export const ARTIFACT_PUBLISH_KIND = 'artifact-publish';
export const ARTIFACT_FETCH_KIND = 'artifact-fetch';
export const INDEX_MEDIA_TYPE = 'application/vnd.oci.image.index.v1+json';
export const ANNOTATION_ARTIFACT_ID = 'dev.impz.artifact.id';
export const ANNOTATION_ARTIFACT_KIND = 'dev.impz.artifact.kind';
export const ANNOTATION_ARTIFACT_TAGS = 'dev.impz.artifact.tags';

// a publish's undo that can't read its index in this long throws, and a later run reads it again
export const INDEX_PROBE_TIMEOUT_MS = 60_000;

// a manifest and a config are read whole, so a set that names a larger one is refused
export const MAX_DOCUMENT_BYTES = 1024 * 1024;
