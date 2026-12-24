import { formatHostLabel, formatImpRef } from '@impz/api';
import type { ExposeResult, PublicAuth } from '@impz/api';
import { updateImpExposure } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { formatImpTarget, readImpByTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { requireUnclaimed } from '../../platform/db/read-imp-claim';
import { requireLiveCaller } from '../../platform/db/require-live-caller';
import { buildMovingError, buildNotFoundError } from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { mintSecret } from '../../platform/secrets/mint-secret';
import { buildCredentialHash } from './build-credential-hash';
import type { HttpsConfig } from './https-config';
import type { RecordsStatus } from './https-service';

const DEFAULT_USER = 'imp';

interface ExposeRequest {
  readonly name: ImpTarget;
  readonly auth: PublicAuth;
  readonly user?: string | undefined;
}

export interface ExposureService {
  readonly expose: (request: ExposeRequest) => Promise<ExposeResult>;
  readonly unexpose: (name: ImpTarget) => Promise<ImpRecord>;

  // Writes the public records once a public imp holds another host label, and returns a warning
  // when the record of that label is not written yet.
  readonly writeRecords: (hostLabel: string) => Promise<string | null>;
}

interface ExposureDeps {
  readonly db: ImpDatabase;
  readonly now: () => number;
  readonly https: HttpsConfig | null;

  readonly updateRecords: () => Promise<RecordsStatus | null>;
}

export function createExposureService(deps: ExposureDeps): ExposureService {
  const requireImp = async (target: ImpTarget): Promise<ImpRecord> => {
    const imp = await readImpByTarget(deps.db, target);

    if (imp === undefined) {
      throw buildNotFoundError('imp', formatImpTarget(target));
    }

    if (imp.moveState !== null) {
      throw buildMovingError(formatImpRef(imp));
    }

    await requireUnclaimed(deps.db, imp.id);

    return imp;
  };

  return {
    expose: async (request) => {
      const https = deps.https;

      if (https === null || https.public === null) {
        throw new ImpdError('PRECONDITION_FAILED', {
          message: 'public imps need IMP_DOMAIN and IMP_PUBLIC_IP on the host',
        });
      }

      const imp = await requireImp(request.name);

      const credential = request.auth === 'none' ? null : mintSecret();
      const user = request.auth === 'basic' ? (request.user ?? DEFAULT_USER) : null;

      const changed = await updateImpExposure(
        deps.db,
        imp.id,
        {
          auth: request.auth,
          user,
          hash: credential === null ? null : buildCredentialHash(credential),
        },
        (trx) => requireLiveCaller(trx, request.name.caller, deps.now()),
      );

      if (changed === undefined) {
        throw buildMovingError(formatImpRef(imp));
      }

      const records = await deps.updateRecords();

      const host = `${formatHostLabel(imp)}.${https.domain}`;
      const warning = buildRecordWarning(host, records);

      return {
        url: `https://${host}`,
        auth: request.auth,
        user,
        credential,
        ...(warning !== null && { warning }),
      };
    },
    unexpose: async (name) => {
      const imp = await requireImp(name);

      const changed = await updateImpExposure(deps.db, imp.id, null, (trx) =>
        requireLiveCaller(trx, name.caller, deps.now()),
      );

      if (changed === undefined) {
        throw buildMovingError(formatImpRef(imp));
      }

      await deps.updateRecords();

      return changed;
    },
    writeRecords: async (hostLabel) => {
      if (deps.https === null || deps.https.public === null) {
        return null;
      }

      const records = await deps.updateRecords();

      return buildRecordWarning(`${hostLabel}.${deps.https.domain}`, records);
    },
  };
}

function buildRecordWarning(host: string, records: RecordsStatus | null): string | null {
  return records === null || records.isOk
    ? null
    : `the DNS record for ${host} is not written yet (${records.error ?? 'unknown error'}); impd tries again every 10 minutes`;
}
