import type { ImpAttributes, ImpRef } from '@impz/api';
import type { CheckedImp } from '../types';

export interface AuditImps {
  readonly readImpByRef: (ref: Readonly<ImpRef>) => Promise<CheckedImp | null>;
  readonly listImps: (which: 'all') => Promise<readonly ImpAttributes[]>;
}

// what a grant can select an imp by, beside its name
type AuditedImpFields = Readonly<Pick<ImpAttributes, 'project' | 'owner' | 'labels'>>;

// The imp an audit row names, as the row records it. A row from before impd recorded a project, or
// a call that named no imp, has nulls. A row that recorded no labels has none.
export interface AuditedImpRef extends AuditedImpFields {
  readonly id: string | null;
  readonly name: string | null;
}
