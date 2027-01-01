import type { Imp as ImpView } from '@impz/api';
import type { ImpNeed, Sight } from '../../api/types';
import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { Imp } from '../../core/write-imp/imp';
import { pickAllowedActions } from './pick-allowed-actions';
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

    const visibleByID = new Map<string, Imp>(visible.map((imp) => [imp.id, imp]));

    const views = shown.flatMap((view) => {
      const imp = visibleByID.get(view.id);

      if (imp === undefined) {
        return [];
      }

      const isAllowed = (need: ImpNeed): boolean =>
        access.decideImp(imp, need, sight.nowMs) === null;

      return [
        {
          ...view,
          canExec: isAllowed('exec'),
          allowedActions: pickAllowedActions(
            {
              state: view.state,
              isClaimed: imp.claim !== null,
              isParked: deps.readParked(imp.id) !== null,
            },
            isAllowed,
          ),
        },
      ];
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
