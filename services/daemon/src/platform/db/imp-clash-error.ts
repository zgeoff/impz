import type { ImpRecord } from './list-imps';

export class ImpClashError extends Error {
  override name = 'ImpClashError';

  readonly column: string;

  // the imp that already holds the host label, when the clash is over the label
  readonly holder: ImpRecord | undefined;

  constructor(column: string, holder?: ImpRecord) {
    super(`another imp has this ${column}`);

    this.column = column;
    this.holder = holder;
  }
}
