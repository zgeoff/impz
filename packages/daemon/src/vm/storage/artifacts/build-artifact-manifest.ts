import type { JsonValue } from '@impz/durable';
import { toCanonicalJson } from '@impz/durable';
import type { ArtifactKind, PartName } from './types';

interface ArtifactManifestPart {
  readonly part: PartName;
  readonly sizeBytes: number;
  readonly sha256: string;
}

export interface ArtifactManifestInput {
  readonly kind: ArtifactKind;
  readonly parts: readonly ArtifactManifestPart[];
  readonly parentDigest: string | null;
  readonly meta: JsonValue | null;
}

export interface ArtifactManifest {
  // the config blob's canonical JSON, and its digest, which the manifest names
  readonly config: string;
  readonly configDigest: string;

  readonly manifest: string;

  // `sha256:` and the hex digest of the manifest's bytes
  readonly digest: string;
}

export const MANIFEST_MEDIA_TYPE = 'application/vnd.oci.image.manifest.v1+json';
export const CONFIG_MEDIA_TYPE = 'application/vnd.impz.artifact.config.v1+json';

// An OCI image manifest with no ID, no time and no retention, so the same bytes get the same
// digest on any host. Every JSON document is in canonical form (RFC 8785).
export function buildArtifactManifest(input: Readonly<ArtifactManifestInput>): ArtifactManifest {
  const config = toCanonicalJson({
    kind: input.kind,
    parts: input.parts.map((part) => part.part),
    parentDigest: input.parentDigest,
    meta: input.meta,
  });

  const configDigest = toSha256Digest(config);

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
      mediaType: `application/vnd.impz.part.${part.part}.v1`,
      digest: `sha256:${part.sha256}`,
      size: part.sizeBytes,
    })),
  });

  return { config, configDigest, manifest, digest: toSha256Digest(manifest) };
}

function toSha256Digest(text: string): string {
  return `sha256:${new Bun.CryptoHasher('sha256').update(text).digest('hex')}`;
}
