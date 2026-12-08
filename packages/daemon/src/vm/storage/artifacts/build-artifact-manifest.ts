import { buildArtifactDocuments } from './build-artifact-documents';
import type { ArtifactManifestInput } from './types';

export interface ArtifactManifest {
  // the config blob's canonical JSON, and its digest, which the manifest names
  readonly config: string;
  readonly configDigest: string;

  readonly manifest: string;

  // `sha256:` and the hex digest of the manifest's bytes
  readonly digest: string;
}

// An OCI image manifest with its digests, so the same bytes get the same digest on any host. Every
// JSON document is in canonical form (RFC 8785).
export function buildArtifactManifest(input: Readonly<ArtifactManifestInput>): ArtifactManifest {
  const documents = buildArtifactDocuments(input, toSha256Digest);

  return { ...documents, digest: toSha256Digest(documents.manifest) };
}

function toSha256Digest(text: string): string {
  return `sha256:${new Bun.CryptoHasher('sha256').update(text).digest('hex')}`;
}
