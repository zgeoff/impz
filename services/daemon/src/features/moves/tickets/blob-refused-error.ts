import type { Refused } from '../../../core/tables/refused';

// The source refused a read, or sent bytes that aren't the blob, which ends the write of them
export class BlobRefusedError extends Error {
  override name = 'BlobRefusedError';

  readonly refused: Refused;

  constructor(refused: Refused) {
    super(refused.message);

    this.refused = refused;
  }
}
