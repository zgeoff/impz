export class ArtifactMissingError extends Error {
  override name = 'ArtifactMissingError';

  readonly code = 'ARTIFACT_MISSING';

  constructor(artifactId: string) {
    super(`no artifact ${artifactId}`);
  }
}
