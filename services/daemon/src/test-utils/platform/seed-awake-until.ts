import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { isRefused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
import type { Impd } from '../../impd/create-impd';

export async function seedAwakeUntil(
  core: Impd['tableCore'],
  id: string,
  awakeUntilMs: number,
): Promise<void> {
  const result = await core.transact((trx) =>
    core.imps.writeImp(trx, { id: toTagged<ImpID>(id), by: 'impd' }, { awakeUntilMs }),
  );

  invariant(!isRefused(result));
}
