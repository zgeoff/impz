export class ArtifactRemovingError extends Error {
  override name = 'ArtifactRemovingError';

  readonly code = 'ARTIFACT_REMOVING';

  constructor(artifactId: string) {
    super(`artifact ${artifactId} is being removed`);
  }
}
