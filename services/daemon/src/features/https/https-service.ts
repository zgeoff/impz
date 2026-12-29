import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import type { TailscaleStatus } from '../../host-net/net/tailscale-status';
import type { HttpsConfig } from '../../platform/http/proxy/https-config';
import type { RecordsStatus } from '../../platform/http/proxy/public-records-link';
import type { ProxyIngress } from '../../platform/http/proxy/types';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { createSemaphore } from '../../platform/process/semaphore';
import type { Ticker, TickerTimer } from '../../platform/process/ticker';
import { startTicker } from '../../platform/process/ticker';
import { createCertManager } from './acme/cert-manager';
import type { CertStore, Certificate } from './acme/cert-store';
import type { IssueCertificate } from './acme/create-acme-issuer';
import { buildPublicOwner } from './dns/dns-provider';
import type { DnsProvider } from './dns/dns-provider';
import { createHttpsListeners } from './https-listeners';
import type { HttpsListeners, ListenerRouting } from './https-listeners';

const RENEW_INTERVAL_MS = 10 * 60_000;
const ADDRESS_INTERVAL_MS = 30_000;

interface HttpsPorts {
  readonly https: number | null;
  readonly http: number | null;
}

interface ListenerSet {
  readonly readAddresses: () => Promise<readonly string[] | null>;
  readonly ports: { readonly https: number; readonly http: number };
  readonly routing?: ListenerRouting;
}

interface OpenListeners {
  readonly readPorts: () => HttpsPorts;
  readonly close: () => Promise<void>;
}

export interface HttpsService {
  readonly start: () => void;
  readonly stopLoops: () => Promise<void>;
  readonly openListeners: (set: ListenerSet) => OpenListeners;
  readonly formatUrl: (label: string) => string;

  readonly updatePublicRecords: () => Promise<RecordsStatus>;

  readonly readRecordsStatus: () => RecordsStatus | null;

  readonly readPorts: () => {
    readonly tailnet: HttpsPorts;
    readonly public: HttpsPorts | null;
  };
  readonly stop: () => Promise<void>;
}

interface HttpsServiceDeps {
  readonly config: HttpsConfig;
  readonly store: CertStore;
  readonly issue: IssueCertificate;
  readonly dns: DnsProvider;
  readonly proxy: ProxyIngress;

  readonly readTailscale: (() => Promise<TailscaleStatus>) | null;
  readonly readServePorts: () => Promise<readonly number[]>;
  readonly now: () => number;

  readonly listPublicImps: () => Promise<readonly string[]>;
  readonly publicScope: ListenerRouting;

  readonly timer?: TickerTimer;

  readonly publicAddress?: string;
}

export function createHttpsService(deps: HttpsServiceDeps): HttpsService {
  const config = deps.config;
  const domain = config.domain;
  const apiHost = config.apiHost;

  const certs = createCertManager({
    domain,
    store: deps.store,
    issue: deps.issue,
    now: deps.now,
  });

  const state: {
    tailnetIp: string | null;
    knowsTailnet: boolean;
    recordsIp: string | null;
    recordsError: string | null;
    checkedServeFor: string | null;
    started: boolean;
    stopped: boolean;
    certificate: Certificate | null;
  } = {
    tailnetIp: null,
    knowsTailnet: false,
    recordsIp: null,
    recordsError: null,
    checkedServeFor: null,
    started: false,
    stopped: false,
    certificate: null,
  };

  const sets = new Map<HttpsListeners, ListenerSet['readAddresses']>();

  const syncAddresses = async (
    listeners: HttpsListeners,
    readAddresses: ListenerSet['readAddresses'],
  ) => {
    const addresses = await readAddresses();

    if (addresses !== null && !state.stopped && sets.has(listeners)) {
      listeners.setAddresses(addresses);
    }
  };

  const openListeners = (set: ListenerSet): OpenListeners => {
    const listeners = createHttpsListeners({
      proxy: deps.proxy,
      domain,
      apiHost,
      httpsPort: set.ports.https,
      httpPort: set.ports.http,
      ...(set.routing !== undefined && { routing: set.routing }),
    });

    sets.set(listeners, set.readAddresses);

    if (state.certificate !== null) {
      listeners.setCertificate(state.certificate);
    }

    if (state.started && !state.stopped) {
      ignoreRejection(
        runLogged('addresses', () => syncAddresses(listeners, set.readAddresses)),
        'runLogged logs the failure',
      );
    }

    return {
      readPorts: listeners.readPorts,
      close: () => {
        sets.delete(listeners);

        return listeners.stop();
      },
    };
  };

  const setCertificate = (certificate: Certificate): void => {
    state.certificate = certificate;

    for (const listeners of sets.keys()) {
      listeners.setCertificate(certificate);
    }
  };

  const listeners = openListeners({
    ports: { https: config.httpsPort, http: config.httpPort },
    readAddresses: async () => {
      const status = await deps.readTailscale?.();

      state.knowsTailnet = status !== undefined && (status.state !== null || status.ip !== null);

      if (!state.knowsTailnet && state.tailnetIp !== null) {
        return null;
      }

      state.tailnetIp = status?.ip ?? null;

      if (state.knowsTailnet && state.tailnetIp === null) {
        state.checkedServeFor = null;
      }

      return state.tailnetIp === null ? ['127.0.0.1'] : ['127.0.0.1', state.tailnetIp];
    },
  });

  const publicConfig = config.public;

  const publicListeners =
    publicConfig === null
      ? null
      : openListeners({
          ports: { https: publicConfig.httpsPort, http: publicConfig.httpPort },
          routing: deps.publicScope,
          readAddresses: () => Promise.resolve([deps.publicAddress ?? '0.0.0.0']),
        });

  const tickers: Ticker[] = [];
  const startupTasks: Promise<unknown>[] = [];

  const startTask = (label: string, intervalMs: number, task: () => Promise<void>): void => {
    const ticker = startTicker({ label, intervalMs, task, timer: deps.timer });

    tickers.push(ticker);
  };

  const runRenewal = async (): Promise<void> => {
    const certificate = await certs.renew();

    if (certificate !== null && !state.stopped) {
      setCertificate(certificate);
    }
  };

  // the tailnet IP changes when Tailscale deletes an ephemeral node that
  // stayed offline
  const setRecords = async (ip: string): Promise<void> => {
    try {
      await deps.dns.setA(apiHost, ip);
      await deps.dns.setA(`*.${domain}`, ip);

      if (state.recordsIp !== ip || state.recordsError !== null) {
        getImpdLogger('https').info('{apiHost} and *.{domain} point at {ip}', {
          apiHost,
          domain,
          ip,
        });
      }

      state.recordsIp = ip;
      state.recordsError = null;
    } catch (error) {
      const message = `cannot point ${apiHost} at ${ip}: ${getErrorMessage(error)}`;

      if (message !== state.recordsError) {
        state.recordsError = message;

        getImpdLogger('https').warning('{message}', { message });
      }
    }
  };

  const checkServePorts = async (ip: string): Promise<void> => {
    state.checkedServeFor = ip;

    const held = await deps.readServePorts();

    for (const port of [config.httpsPort, config.httpPort]) {
      if (held.includes(port)) {
        getImpdLogger('https').warning(
          'tailscale serve holds tailnet port {port}, so impd never sees that traffic; remove it with `tailscale serve --https={port} off` or `tailscale serve reset`',
          { port: String(port) },
        );
      }
    }
  };

  const updateAddresses = async (): Promise<void> => {
    await Promise.all([...sets].map(([set, readAddresses]) => syncAddresses(set, readAddresses)));

    const ip = state.tailnetIp;

    if (state.stopped || !state.knowsTailnet || ip === null) {
      return;
    }

    if (state.checkedServeFor !== ip) {
      await checkServePorts(ip);
    }

    await setRecords(ip);
  };

  const publicOwner = buildPublicOwner(domain);

  const applyPublicRecords = async (): Promise<void> => {
    const ip = publicConfig?.ip ?? null;
    const wanted = ip === null ? [] : await deps.listPublicImps();

    const present = await deps.dns.listA(domain, publicOwner);

    for (const name of wanted) {
      const fqdn = `${name}.${domain}`;

      if (ip !== null && present.get(fqdn) !== ip) {
        await deps.dns.setA(fqdn, ip, publicOwner);

        getImpdLogger('https').info('{fqdn} points at {ip} (public)', { fqdn, ip });
      }
    }

    for (const fqdn of present.keys()) {
      const label = fqdn.slice(0, -(domain.length + 1));

      if (label.includes('.') || wanted.includes(label)) {
        continue;
      }

      await deps.dns.removeA(fqdn, publicOwner);

      getImpdLogger('https').info('removed {fqdn} (no longer public)', { fqdn });
    }
  };

  const recordsGate = createSemaphore(1);
  let recordsStatus: RecordsStatus | null = null;

  const updatePublicRecords = (): Promise<RecordsStatus> =>
    recordsGate.run(async () => {
      try {
        await applyPublicRecords();

        recordsStatus = { isOk: true, error: null, at: deps.now() };
      } catch (error) {
        const message = getErrorMessage(error);

        getImpdLogger('https').warning('public records: {message}', { message });

        recordsStatus = { isOk: false, error: message, at: deps.now() };
      }

      return recordsStatus;
    });

  const stopLoops = async () => {
    state.stopped = true;

    await Promise.all([...startupTasks, ...tickers.map((ticker) => ticker.stop())]);
  };

  return {
    openListeners,
    formatUrl: (label) => {
      const port = config.httpsPort === 443 ? '' : `:${String(config.httpsPort)}`;

      return `https://${label}.${domain}${port}`;
    },
    updatePublicRecords,
    readRecordsStatus: () => recordsStatus,
    readPorts: () => ({
      tailnet: listeners.readPorts(),
      public: publicListeners?.readPorts() ?? null,
    }),
    start: () => {
      state.started = true;

      const certificate = certs.load();

      if (certificate !== null) {
        setCertificate(certificate);
      }

      if (deps.readTailscale === null) {
        getImpdLogger('https').info(
          'no tailnet; https://<imp>.{domain} answers only inside the host container',
          { domain },
        );
      }

      startupTasks.push(
        runLogged('addresses', updateAddresses),
        runLogged('renewal', runRenewal),
        runLogged('public records', async () => {
          await updatePublicRecords();
        }),
      );

      startTask('https renewal', RENEW_INTERVAL_MS, runRenewal);

      startTask('https public records', RENEW_INTERVAL_MS, async () => {
        await updatePublicRecords();
      });

      startTask('https addresses', ADDRESS_INTERVAL_MS, updateAddresses);
    },
    stopLoops,
    stop: async () => {
      const opened = [...sets.keys()];

      sets.clear();

      await Promise.all([stopLoops(), ...opened.map((set) => set.stop())]);
    },
  };
}

async function runLogged(label: string, task: () => Promise<void>): Promise<void> {
  try {
    await task();
  } catch (error) {
    getImpdLogger('https').warning('{label}: {error}', { label, error: getErrorMessage(error) });
  }
}
