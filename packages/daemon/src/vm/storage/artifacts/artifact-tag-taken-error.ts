export class ArtifactTagTakenError extends Error {
  override name = 'ArtifactTagTakenError';

  readonly code = 'ARTIFACT_TAG_TAKEN';

  constructor(tag: string, artifactId: string) {
    super(`tag ${tag} names artifact ${artifactId} already`);
  }
}
