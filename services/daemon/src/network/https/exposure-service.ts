import { formatHostLabel } from '@impz/api';
import type { ExposeResult, PublicAuth } from '@impz/api';
import type { ImpRightsWriter } from '../../platform/db/imp-rights-writer';
import { writeImpExposure } from '../../platform/db/list-imps';
import type { ImpRecord, StoredPublicAuth } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { formatImpTarget, readImpByTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import { requireLiveCaller } from '../../platform/db/require-live-caller';
import { buildNotFoundError } from '../../platform/errors/build-not-found-error';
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
  readonly writeImpRights: ImpRightsWriter;
  readonly now: () => number;
  readonly https: HttpsConfig | null;

  readonly updateRecords: () => Promise<RecordsStatus | null>;
}

export function createExposureService(deps: ExposureDeps): ExposureService {
  const setExposure = async (target: ImpTarget, next: StoredPublicAuth | null) => {
    const imp = await readImpByTarget(deps.db, target);

    if (imp === undefined) {
      throw buildNotFoundError('imp', formatImpTarget(target));
    }

    return deps.writeImpRights(imp, (trx, id, at) => writeImpExposure(trx, id, at, next), {
      check: (trx) => requireLiveCaller(trx, target.caller, deps.now()),
    });
  };

  return {
    expose: async (request) => {
      const https = deps.https;

      if (https === null || https.public === null) {
        throw new ImpdError('PRECONDITION_FAILED', {
          message: 'public imps need IMP_DOMAIN and IMP_PUBLIC_IP on the host',
        });
      }

      const credential = request.auth === 'none' ? null : mintSecret();
      const user = request.auth === 'basic' ? (request.user ?? DEFAULT_USER) : null;

      const changed = await setExposure(request.name, {
        auth: request.auth,
        user,
        hash: credential === null ? null : buildCredentialHash(credential),
      });

      const records = await deps.updateRecords();

      const host = `${formatHostLabel(changed)}.${https.domain}`;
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
      const changed = await setExposure(name, null);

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
