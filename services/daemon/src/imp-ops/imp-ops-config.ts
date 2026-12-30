import type { BackupConfig } from '../features/backups/backup-config';
import type { IdentityConfig } from '../identity/identity-config';

interface MovesConfig {
  readonly peerUrl: string | null;
  readonly testCidr: string | null;

  // whether this host takes a move that a sender opens with a signed call, and sends its own
  // moves as artifact sets
  readonly sets: boolean;
}

export interface ImpOpsConfig extends IdentityConfig {
  readonly idleTimeoutS: number;

  // percent of one core, so a VM with several vCPUs can exceed 100
  readonly idleCpuPercent: number;
  readonly backup: BackupConfig | null;

  // the most checkpoints one imp holds, and the most disk bytes they stand for; 0 is no limit
  readonly checkpointMaxCount: number;
  readonly checkpointMaxBytes: number;
  readonly moves: MovesConfig;

  // The OCI repository that artifact sets go to and come from, such as
  // `registry.example/impz/artifacts`. null builds no registry repository.
  readonly artifactRegistry: string | null;

  // null with namespaces off
  readonly guestNetns: { readonly instance: string } | null;

  // null with the jailer off
  readonly jailerBin: string | null;
}
