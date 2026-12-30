import { findField } from '../find-field';
import type { AuditedImp } from './api-audit';

// The imp a fork made takes its ID, name and project from the call's own result; any other call
// keeps the imp it named.
export function toMadeImp(
  procedure: string,
  named: Readonly<AuditedImp> | null,
  output: unknown,
): AuditedImp | null {
  if (procedure !== 'imps.fork') {
    return named;
  }

  const id = findField(output, 'id');
  const name = findField(output, 'name');

  return id === null || name === null ? named : { id, project: findField(output, 'project'), name };
}
