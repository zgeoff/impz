import type { PublicPart } from '@impz/api/public';
import invariant from 'tiny-invariant';
import type { ImpRecord } from '../platform/db/list-imps';
import { makeImpFieldValidator } from './make-imp-field-validator';
import type { ApiPart } from './types';

type ImpFieldSource = Pick<
  ImpRecord,
  'id' | 'state' | 'vmId' | 'wakeCount' | 'awakeMs' | 'sleptAt' | 'sleepVMID'
>;

export function collectImpFieldPresenters(
  declarations: Readonly<Record<string, PublicPart>>,
  parts: readonly ApiPart[],
) {
  return parts.flatMap((part) => {
    const present = part.impFields?.present;

    if (typeof present !== 'function') {
      return [];
    }

    const name = part.name;
    const fields = declarations[name]?.impFields;

    invariant(fields, `${name} has no imp field declaration for its presenter`);

    const validate = makeImpFieldValidator(name, fields);

    return [
      {
        name,
        present: async (imp: ImpFieldSource) => {
          const share = await present({
            id: imp.id,
            state: imp.state,
            vmID: imp.vmId,
            wakeCount: imp.wakeCount,
            awakeMs: imp.awakeMs,
            sleptAt: imp.sleptAt,
            sleepVMID: imp.sleepVMID,
          });

          const checked = await validate(imp.id, share);

          return checked;
        },
      },
    ];
  });
}
