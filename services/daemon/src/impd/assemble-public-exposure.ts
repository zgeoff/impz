import type { HttpsConfig } from '../features/https/read-https-config';
import type { ExposureStore } from '../features/public-exposure/create-exposure-store';
import { createPublicExposure } from '../features/public-exposure/create-public-exposure';
import type { PublicExposureDeps } from '../features/public-exposure/types';
import { mintSecret } from '../platform/secrets/mint-secret';
import { buildImpdLog } from './build-impd-log';

type Site = NonNullable<PublicExposureDeps['site']>;

interface ExposureCore extends Pick<PublicExposureDeps, 'transact' | 'appendChange' | 'stopping'> {
  readonly exposures: ExposureStore;
  readonly imps: Omit<PublicExposureDeps['imps'], 'readImp'>;

  // an imp as a caller sees it, so no claimed one
  readonly readViewImp: PublicExposureDeps['imps']['readImp'];
}

export function assemblePublicExposure(
  core: ExposureCore,
  proxy: Pick<PublicExposureDeps, 'findKnownLabel'>,
  site: {
    readonly config: HttpsConfig;
    readonly https: Pick<Site, 'openListeners' | 'dns'>;
  } | null,
  nowMs: () => number,
) {
  return createPublicExposure(core.exposures, {
    transact: core.transact,
    appendChange: core.appendChange,
    imps: { ...core.imps, readImp: core.readViewImp },
    findKnownLabel: proxy.findKnownLabel,
    site: site === null ? null : buildSite(site.config, site.https),
    nowMs,
    mintSecret,
    log: buildImpdLog('public'),
    stopping: core.stopping,
  });
}

function buildSite(config: HttpsConfig, https: Pick<Site, 'openListeners' | 'dns'>): Site {
  const settings = config.public;

  return {
    domain: config.domain,
    openListeners: https.openListeners,
    dns: https.dns,
    place:
      settings === null
        ? null
        : {
            address: settings.ip,
            ports: { https: settings.httpsPort, http: settings.httpPort },
          },
  };
}
