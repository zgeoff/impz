import type { Imp as ImpView } from '@impz/api';
import type { Sight } from '../../api/types';
import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { ImpViewDeps, SeenImp } from './types';

export function createImpViews(deps: ImpViewDeps) {
  const readCallerImps = async (sight: Sight, seen: readonly SeenImp[]): Promise<ImpView[]> => {
    if (seen.length === 0) {
      return [];
    }

    const access = sight.caller.access;

    const shown = await deps.readBaseViews(seen);
    const imps = await deps.readViewImps(shown.map((imp) => imp.id));

    const visible = imps.filter((imp) =>
      access.canSee({ ...imp, isHidden: imp.claim?.isHidden === true }, sight.nowMs),
    );

    const permissions = new Map<string, boolean>(
      visible.map((imp) => [imp.id, access.decideImp(imp, 'exec', sight.nowMs) === null]),
    );

    const views = shown.flatMap((imp) => {
      const canExec = permissions.get(imp.id);

      return canExec === undefined ? [] : [{ ...imp, canExec }];
    });

    if (deps.readFields === null) {
      return views;
    }

    const enriched = await deps.readFields(views, visible, sight.caller);

    const byID = new Map(enriched.map((imp) => [imp.id, imp]));

    return views.map((imp) => byID.get(imp.id) ?? imp);
  };

  const readCallerImp = async (
    sight: Sight,
    imp: SeenImp,
    reference: string,
  ): Promise<ImpView | Refused> => {
    const [shown] = await readCallerImps(sight, [imp]);

    return (
      shown ??
      buildRefused('NOT_FOUND', `imp ${reference} not found`, { kind: 'imp', name: reference })
    );
  };

  return { readCallerImps, readCallerImp };
}
