import type { ImpAttributes } from '@impz/api';

export class ImpClashError extends Error {
  override name = 'ImpClashError';

  readonly column: string;

  // the imp that already holds the host label, when the clash is over the label
  readonly holder: ImpAttributes | undefined;

  constructor(column: string, holder?: ImpAttributes) {
    super(`another imp has this ${column}`);

    this.column = column;
    this.holder = holder;
  }
}
