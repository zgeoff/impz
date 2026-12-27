import type { ImpEventDetail } from '@impz/api';

interface Sleeping {
  readonly kind: 'sleeping';

  // A memory fork puts a new imp to sleep before it has had a VM.
  readonly vmID: string | null;
  readonly sleptAt: Date;
  readonly detail: ImpEventDetail;
}

interface Running {
  readonly kind: 'running';
  readonly vmID: string;
  readonly firecrackerVersion: string;
  readonly detail: ImpEventDetail;
}

export type ImpFact = Sleeping | Running;
