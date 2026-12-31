import { toCanonicalJson } from '@impz/durable';
import { CONFIG_MEDIA_TYPE, MANIFEST_MEDIA_TYPE } from './constants';
import { toPartMediaType } from './to-part-media-type';
import type { ArtifactManifestInput } from './types';

// The canonical JSON of an artifact's config and of the manifest that names it, with no ID, no time
// and no retention, so the same bytes get the same documents on any host. The caller says how to
// get the config's digest: a hash of its text, or a digest it stored.
export function buildArtifactDocuments(
  input: Readonly<ArtifactManifestInput>,
  toConfigDigest: (config: string) => string,
): Readonly<{ config: string; configDigest: string; manifest: string }> {
  const config = toCanonicalJson({
    kind: input.kind,
    parts: input.parts.map((part) => part.part),
    parentDigest: input.parentDigest,
    meta: input.meta,
  });

  const configDigest = toConfigDigest(config);

  const manifest = toCanonicalJson({
    schemaVersion: 2,
    mediaType: MANIFEST_MEDIA_TYPE,
    artifactType: `application/vnd.impz.${input.kind}.v1`,
    config: {
      mediaType: CONFIG_MEDIA_TYPE,
      digest: configDigest,
      size: Buffer.byteLength(config),
    },
    layers: input.parts.map((part) => ({
      mediaType: toPartMediaType(part.part),
      digest: `sha256:${part.sha256}`,
      size: part.sizeBytes,
    })),
  });

  return { config, configDigest, manifest };
}
