import type { ArtifactSetErrorCode } from './types';

export class ArtifactSetError extends Error {
  override name = 'ArtifactSetError';

  readonly code: ArtifactSetErrorCode;

  constructor(code: ArtifactSetErrorCode, message: string) {
    super(message);

    this.code = code;
  }
}
