import type { DiskOperations } from '../../drivers/disk/types';
import type { ArtifactService } from '../../files/artifacts/types';
import type { BootDependencies } from '../boot/build-child-boot';
import type { RestoreCalls } from './create-restore-operation';

export interface RestoreDependencies
  extends Pick<RestoreCalls, 'now' | 'startHooks'>, BootDependencies {
  readonly findPaths: (id: string) => { readonly snapshotDir: string };
  readonly disk: DiskOperations;
  readonly artifacts: Pick<ArtifactService, 'holdArtifact' | 'releaseArtifact' | 'readTagged'>;
}
