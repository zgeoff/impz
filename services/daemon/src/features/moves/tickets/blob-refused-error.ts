import type { Refused } from '../../../core/tables/refused';

// The source refused a read, which ends the write that was waiting for its bytes
export class BlobRefusedError extends Error {
  override name = 'BlobRefusedError';

  readonly refused: Refused;

  constructor(refused: Refused) {
    super(refused.message);

    this.refused = refused;
  }
}
