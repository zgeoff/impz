import { parseImpRef } from '@impz/api';
import { toSettledResult } from '@zgeoff/std';
import type { ImpRecord } from '../../../platform/db/list-imps';
import { findField } from '../find-field';
import type { CallAccessReaders, CallAccessRequest } from '../types';
import { findImpName, toAuditedImp } from './api-audit';
import type { AuditedImp } from './api-audit';

interface AuditedImpRead {
  readonly imp: AuditedImp | null;
  readonly failure: { readonly reason: unknown } | null;
}

// a procedure that makes an imp names a new one, which no existing imp is read for
const NEW_NAME_PROCEDURES: ReadonlySet<string> = new Set(['imps.create', 'imps.fork']);

// The imp a call names, read before it runs. A new name is never read: it names the imp the call
// makes, in its source's project for a fork. A read that failed leaves the names the call spelled,
// with no ID.
export async function readAuditedImp(
  call: Omit<CallAccessRequest, 'onClaimedImp'>,
  readImp: CallAccessReaders['readImp'],
): Promise<AuditedImpRead> {
  const isNew = NEW_NAME_PROCEDURES.has(call.procedure);
  const named = findImpName(call.procedure, call.input, call.access);
  const source = call.procedure === 'imps.fork' ? findField(call.input, 'source') : null;
  const text = isNew ? source : named;
  const ref = text === null ? null : parseImpRef(text);
  const reading = ref === null ? Promise.resolve(undefined) : readImp(ref);

  const read = await toSettledResult(reading);

  const record = read.status === 'fulfilled' ? read.value : undefined;

  return {
    imp: isNew
      ? toNewAuditedImp(named, source, record, findField(call.input, 'project'))
      : toAuditedImp(named, record),
    failure: read.status === 'rejected' ? { reason: read.reason } : null,
  };
}

// The imp a create or a fork makes, which has no ID yet, in the project the input names. A fork
// that names none lands in its source's project, so one whose source no read found by ID records
// no imp rather than the new name with no project.
function toNewAuditedImp(
  text: string | null,
  sourceText: string | null,
  source: Readonly<ImpRecord> | undefined,
  project: string | null,
): AuditedImp | null {
  if (text === null) {
    return null;
  }

  if (sourceText === null) {
    return { id: null, project, name: text };
  }

  const placed = toAuditedImp(sourceText, source);

  return placed === null ? null : { id: null, project: project ?? placed.project, name: text };
}
