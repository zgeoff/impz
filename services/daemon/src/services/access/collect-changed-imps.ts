import { findField } from './find-field';
import type { CallAccessRequest } from './types';

const HOST_IMP_FIELDS: Readonly<Record<string, readonly string[]>> = {
  'images.add': ['imp'],
};

export function collectChangedImps(call: CallAccessRequest): string[] {
  const access = call.access;

  if (access === null || access.scope === 'read' || call.procedure === 'imps.remove') {
    return [];
  }

  const fields =
    access.on === 'imp' || access.on === 'grant' ? access.fields : HOST_IMP_FIELDS[call.procedure];

  return (fields ?? []).flatMap((field) => findField(call.input, field) ?? []);
}
