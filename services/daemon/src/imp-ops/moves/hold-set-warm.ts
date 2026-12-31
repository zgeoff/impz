import type { ArtifactService } from '../../core/files/artifacts/types';
import type { MoveFileHolds } from '../../features/moves/move-file-holds';
import { ImpdError } from '../../platform/errors/impd-error';
import { buildSystemDrivePath } from '../../vm/storage/build-imp-paths';
import { captureSetDrive } from './capture-set-drive';

// Has the set hold a sleeping imp's memory as it is, and capture the system drive when the receiver
// lacks it. Returns the drive artifact's ID, or undefined when the set carries no drive.
export async function holdSetWarm(
  deps: Readonly<{ artifacts: Pick<ArtifactService, 'createArtifact'>; fileHolds: MoveFileHolds }>,
  request: Readonly<{
    holder: ReturnType<MoveFileHolds['buildHolder']>;
    dataDir: string;
    sleepArtifactId: string;
    driveSha256: string;
    isDriveNeeded: boolean;
  }>,
): Promise<string | undefined> {
  const held = await deps.fileHolds.holdFiles(request.sleepArtifactId, request.holder);

  if (held.kind === 'refused') {
    throw new ImpdError('CONFLICT', {
      message: `the memory could not be held: ${held.refusal.code}`,
    });
  }

  if (!request.isDriveNeeded) {
    return undefined;
  }

  return captureSetDrive(deps.artifacts, {
    holder: request.holder,
    sha256: request.driveSha256,
    path: buildSystemDrivePath(request.dataDir, request.driveSha256),
  });
}
