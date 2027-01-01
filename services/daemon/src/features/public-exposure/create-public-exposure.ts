import { formatHostLabel } from '@impz/api';
import type { ImpAddress } from '@impz/api';
import { ignoreRejection } from '@zgeoff/std';
import type { Call, Handlers } from '../../api/types';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
import type { Imp } from '../../core/write-imp/imp';
import { mintSecret } from '../../platform/secrets/mint-secret';
import { buildCredentialHash } from './build-credential-hash';
import { collectPublicImps } from './collect-public-imps';
import type { ExposureStore } from './create-exposure-store';
import { RECORDS_INTERVAL_MS, createPublicRecords } from './create-public-records';
import { createPublicRequests } from './create-public-requests';
import type { Exposure, ImpChange, PublicExposureDeps } from './types';

const DEFAULT_USER = 'imp';

export function createPublicExposure(store: ExposureStore, deps: PublicExposureDeps) {
  const site = deps.site;
  const place = site?.place ?? null;

  const listExposed = async (): Promise<readonly Imp[]> => {
    const imps = await deps.imps.listImps('shown');
    const exposures = await store.readExposures(imps.map((imp) => imp.id));

    return collectPublicImps(imps, exposures);
  };

  const requests = createPublicRequests({
    findKnownLabel: deps.findKnownLabel,
    nowMs: deps.nowMs,
    readImp: deps.imps.readImp,
    readExposure: store.readExposure,
  });

  const records =
    site === null
      ? null
      : createPublicRecords({
          dns: site.dns,
          domain: site.domain,
          address: place?.address ?? null,
          listPublicImps: listExposed,
          nowMs: deps.nowMs,
          stopping: deps.stopping,
        });

  const setExposure = async (call: Call, next: Exposure | null) => {
    const changed = await deps.transact(async (trx) => {
      const imp = await deps.imps.writeImp(trx, { id: call.impID, by: call.by }, {});

      if (isRefused(imp)) {
        return imp;
      }

      await store.writeExposure(trx, imp, next);
      await deps.appendChange(trx, call.impID, 'exposed');

      return imp;
    });

    if (isRefused(changed)) {
      return changed;
    }

    // those that came in under the old exposure
    requests.endRequests(call.impID);

    await records?.syncRecords();

    return changed;
  };

  const procedures: Handlers<'public-exposure'> = {
    imps: {
      expose: async (input, call) => {
        if (site === null || place === null) {
          const missing = site === null ? 'IMP_DOMAIN and IMP_PUBLIC_IP' : 'IMP_PUBLIC_IP';

          return buildRefused('PRECONDITION_FAILED', `public imps need ${missing} on the host`);
        }

        const credential = input.auth === 'none' ? null : mintSecret();
        const user = input.auth === 'basic' ? (input.user ?? DEFAULT_USER) : null;

        const imp = await setExposure(call, {
          auth: input.auth,
          user,
          hash: credential === null ? null : buildCredentialHash(credential),
        });

        if (isRefused(imp)) {
          return imp;
        }

        const warning = records?.findWarning(imp) ?? null;

        return {
          url: `https://${formatHostLabel(imp)}.${site.domain}`,
          auth: input.auth,
          user,
          credential,
          ...(warning !== null && { warning }),
        };
      },
      unexpose: async (_input, call) => {
        const imp = await setExposure(call, null);

        return isRefused(imp) ? imp : call.showImp(call.impID);
      },
    },
  };

  const syncAfter = (change: ImpChange): void => {
    const before = change.before;
    const after = change.after;

    if (before === null || records === null) {
      return;
    }

    const hasLeft = after === null || formatHostLabel(before) !== formatHostLabel(after);

    if (hasLeft && records.canHaveRecord(before)) {
      ignoreRejection(records.syncRecords(), 'the pass keeps and logs its own failure');
    }
  };

  return {
    name: 'public-exposure',
    hostSection: 'public',
    procedures,
    impFields: {
      names: ['public'],
      readEvent: async (ids: readonly ImpID[]) => {
        const exposures = await store.readExposures(ids);

        return new Map(
          [...exposures].map(([id, exposure]) => [id, { public: { auth: exposure.auth } }]),
        );
      },
      read: async (imps: readonly Imp[]) => {
        const exposures = await store.readExposures(imps.map((imp) => imp.id));

        return new Map(
          imps.flatMap((imp) => {
            const exposure = exposures.get(imp.id);

            if (exposure === undefined) {
              return [];
            }

            const warning = records?.findWarning(imp) ?? null;

            return [
              [
                imp.id,
                { public: { auth: exposure.auth, ...(warning !== null && { warning }) } },
              ] as const,
            ];
          }),
        );
      },
    },

    // not awaited, so an outage of the DNS provider never holds up the start
    open: () => {
      const unfollow = deps.imps.followImps('shown', syncAfter);

      const listeners =
        place === null
          ? null
          : site?.openListeners({
              // every address of the host, since the public one may belong to a router in front of it
              readAddresses: () => Promise.resolve(['0.0.0.0']),
              ports: place.ports,
              routing: requests.routing,
            });

      if (records !== null) {
        ignoreRejection(records.syncRecords(), 'the pass keeps and logs its own failure');
      }

      return Promise.resolve(async () => {
        unfollow();

        await Promise.all([listeners?.close(), records?.waitForPass()]);
      });
    },
    loops:
      records === null
        ? []
        : [{ name: 'records', everyMs: RECORDS_INTERVAL_MS, run: records.runScheduledPass }],
    readHostInfo: async () => {
      if (place === null || records === null) {
        return null;
      }

      const exposed = await listExposed();

      return { ip: place.address, imps: exposed.length, records: records.readState() };
    },

    listAddresses: async (
      imp: Pick<Imp, 'id' | 'project' | 'name'>,
    ): Promise<readonly ImpAddress[]> => {
      const exposure = await store.readExposure(imp.id);

      return site === null || place === null || exposure === null
        ? []
        : [
            {
              kind: 'public',
              url: `https://${formatHostLabel(imp)}.${site.domain}`,
              service: null,
            },
          ];
    },
  } as const;
}
