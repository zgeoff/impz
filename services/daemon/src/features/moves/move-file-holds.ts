import type { ArtifactHolder, HoldArtifactResult } from '../../core/files/artifacts/types';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';

export type MoveFileHolder = string & { readonly moveFileHolder: true };

export interface MoveFileHolds {
  readonly buildHolder: (
    kind: 'move' | 'move-receive',
    ticketId: string,
  ) => MoveFileHolder & ArtifactHolder;
  readonly readIsHeld: (holder: MoveFileHolder, id?: string) => Promise<boolean>;
  readonly holdFiles: (
    id: string,
    holder: MoveFileHolder,
    previous?: ArtifactHolder,
  ) => Promise<HoldArtifactResult>;
  readonly dropFiles: (holder: MoveFileHolder, trx?: ImpTransaction) => Promise<void>;
  readonly dropUnlistedFiles: (
    holder: MoveFileHolder,
    keptIDs: readonly string[],
    trx: ImpTransaction,
  ) => Promise<void>;
}
