import { publicParts } from '@impz/api';
import type { Imp } from '@impz/api';
import type { Clock } from '@zgeoff/std';
import { makeImpFieldReader } from '../api/make-imp-field-reader';
import type { PartAccess } from '../api/types';
import { toLeaseSummary } from '../identity/auth/require-lease-holder';
import { readPresentedLeases } from '../imps/imps/imp-presenter';
import type { ImpService } from '../imps/imps/imp-service';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { buildNotFoundError } from '../platform/errors/build-not-found-error';
import { isImpVisible } from '../platform/principal/is-imp-visible';
import type { Principal } from '../platform/principal/types';

// who a view is for, at the instant it decides: the principal owns its leases and says which imps
// it may see
interface Viewer {
  readonly principal: Readonly<Principal>;
  readonly nowMs: number;
  readonly ends?: AbortSignal | null;
}

type Sight = Pick<Viewer, 'principal' | 'nowMs'>;

export interface CallerImps {
  readonly listCallerImps: (sight: Readonly<Sight>, builders?: boolean) => Promise<Imp[]>;
  readonly readCallerImps: (viewer: Readonly<Viewer>, imps: readonly Imp[]) => Promise<Imp[]>;
  readonly readCallerImp: (viewer: Readonly<Viewer>, imp: Imp | Promise<Imp>) => Promise<Imp>;
}

interface FieldSources {
  readonly apiParts: PartAccess;
  readonly clock: Pick<Clock, 'now' | 'schedule'>;
}

export function buildCallerImps(
  imps: Pick<ImpService, 'listImps' | 'listImpRecords' | 'readLeases'>,
  deps: FieldSources,
): CallerImps {
  const readFields = makeImpFieldReader(publicParts, deps.apiParts.parts, deps.clock);

  const listCallerImps = async (sight: Readonly<Sight>, builders = true) => {
    const listed = await imps.listImps(
      (imp) =>
        (builders || imp.kind !== 'builder') &&
        isImpVisible(sight.principal, toImpAttributes(imp), 'read', sight.nowMs),
    );

    // read after the list, so an imp that was destroyed since has no record and drops out
    const records = await imps.listImpRecords();

    const byID = new Map(records.map((record) => [record.id, toImpAttributes(record)]));

    return listed.filter((imp) => {
      const attributes = byID.get(imp.id);

      return (
        attributes !== undefined && isImpVisible(sight.principal, attributes, 'read', sight.nowMs)
      );
    });
  };

  const readCallerImps = async (viewer: Readonly<Viewer>, shown: readonly Imp[]) => {
    const unread = shown.filter((imp) => readPresentedLeases(imp) === undefined);

    const byImp = await imps.readLeases(unread.map((imp) => imp.id));

    const lease = { principal: viewer.principal, nowMs: viewer.nowMs };

    const views = shown.map((imp) => {
      const leases = readPresentedLeases(imp) ?? byImp.get(imp.id) ?? [];

      return { ...imp, leases: toLeaseSummary(lease, imp.name, leases) };
    });

    if (views.length === 0) {
      return views;
    }

    const records = await deps.apiParts.readViewImps(views.map((imp) => imp.id));

    const visible = records.filter(
      (imp) =>
        imp.claim?.isHidden !== true &&
        isImpVisible(viewer.principal, toImpAttributes(imp), 'read', viewer.nowMs),
    );

    if (!readFields) {
      const ids = new Set<string>(visible.map((imp) => imp.id));

      return views.filter((imp) => ids.has(imp.id));
    }

    return readFields(views, visible, {
      principal: viewer.principal,
      ended: viewer.ends ?? new AbortController().signal,
    });
  };

  const readCallerImp = async (viewer: Readonly<Viewer>, imp: Imp | Promise<Imp>) => {
    const original = await imp;
    const [shown] = await readCallerImps(viewer, [original]);

    if (shown === undefined) {
      throw buildNotFoundError('imp', original.id);
    }

    return shown;
  };

  return { listCallerImps, readCallerImps, readCallerImp };
}
