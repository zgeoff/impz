import type { Imp, ImpAttributes } from '@impz/api';
import type { LiveCredential } from '../../api/types';
import { toImpAttributes } from '../../core/write-imp/to-imp-attributes';
import { isImpVisible } from './principal/is-imp-visible';
import type { ImpLists } from './types';

export async function listCallerImps(
  imps: ImpLists,
  sight: Readonly<LiveCredential>,
): Promise<Imp[]> {
  const canRead = (imp: Readonly<ImpAttributes>) =>
    isImpVisible(sight.principal, toImpAttributes(imp), 'read', sight.nowMs);

  const views = await imps.readViews(canRead);

  // read after the views, so an imp that was destroyed since drops out
  const current = await imps.listImps('shown');

  const readable = new Set(current.filter((imp) => canRead(imp)).map((imp) => imp.id));

  return views.filter((imp) => readable.has(imp.id));
}
