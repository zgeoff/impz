import { ImpdError } from '../../platform/errors/impd-error';
import type { ArtifactHolder, ArtifactService } from '../../vm/storage/artifacts/types';

// Captures the system drive that a receiver lacks as an artifact of its own, held by the set that
// carries it, and returns the artifact's ID. The artifact's meta names the drive's SHA-256, which
// the receiver holds the drive to.
export async function captureSetDrive(
  artifacts: Pick<ArtifactService, 'createArtifact'>,
  request: Readonly<{ holder: ArtifactHolder; sha256: string; path: string }>,
): Promise<string> {
  const created = await artifacts.createArtifact({
    kind: 'system-drive',
    origin: null,
    source: { kind: 'files', parts: { disk: request.path } },
    meta: { sha256: request.sha256 },
    holder: request.holder,
  });

  if (created.kind === 'refused') {
    throw new ImpdError('CONFLICT', {
      message: `the system drive could not be captured: ${created.refusal.code}`,
    });
  }

  return created.artifact.id;
}
