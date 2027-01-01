import { collectHostLabels } from '@impz/api';
import type { ImpAddress } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import type { Log } from '../../core/tables/types';
import type { Imp } from '../../core/write-imp/imp';
import type { ProxyIngress } from '../../services/wake-proxy/types';
import { createCertManager } from './acme/cert-manager';
import type { CertStore, Certificate } from './acme/cert-store';
import type { IssueCertificate } from './acme/create-acme-issuer';
import type { DnsProvider } from './dns/dns-provider';
import { createHttpsListeners } from './https-listeners';
import type { HttpsListeners, ListenerRouting } from './https-listeners';
import type { HttpsConfig } from './read-https-config';
import type { BuildErrorPage, HttpsInfo, Loop, ReadTailnet, StartLoop } from './types';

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

  // of the imp and of each of its services; none while no certificate is served
  readonly listAddresses: (
    imp: Pick<Imp, 'name' | 'project' | 'servicePorts'>,
  ) => Promise<readonly ImpAddress[]>;

  // of the listeners on loopback and the tailnet
  readonly readPorts: () => HttpsPorts;

  // of the certificate, the records of the API host and the wildcard, and every set of listeners
  readonly readStatus: () => Pick<HttpsInfo, 'certificate' | 'records' | 'notListening'>;
  readonly stop: () => Promise<void>;
}

interface HttpsServiceDeps {
  readonly config: HttpsConfig;
  readonly store: CertStore;
  readonly issue: IssueCertificate;
  readonly dns: DnsProvider;
  readonly proxy: ProxyIngress;

  // null: this host uses no Tailscale
  readonly readTailnet: ReadTailnet | null;
  readonly readServePorts: () => Promise<readonly number[]>;
  readonly now: () => number;
  readonly startLoop: StartLoop;
  readonly buildErrorPage: BuildErrorPage;
  readonly log: Log;
}

export function createHttpsService(deps: HttpsServiceDeps): HttpsService {
  const config = deps.config;
  const domain = config.domain;
  const apiHost = config.apiHost;
  const log = deps.log;

  const certs = createCertManager({
    domain,
    store: deps.store,
    issue: deps.issue,
    now: deps.now,
    log,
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
      buildErrorPage: deps.buildErrorPage,
      log,
      ...(set.routing !== undefined && { routing: set.routing }),
    });

    sets.set(listeners, set.readAddresses);

    if (state.certificate !== null) {
      listeners.setCertificate(state.certificate);
    }

    if (state.started && !state.stopped) {
      ignoreRejection(
        runLogged(log, 'addresses', () => syncAddresses(listeners, set.readAddresses)),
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
      const tailnet = await deps.readTailnet?.();

      state.knowsTailnet = tailnet !== undefined && tailnet !== null;

      if (!state.knowsTailnet && state.tailnetIp !== null) {
        return null;
      }

      state.tailnetIp = tailnet?.address ?? null;

      if (state.knowsTailnet && state.tailnetIp === null) {
        state.checkedServeFor = null;
      }

      return state.tailnetIp === null ? ['127.0.0.1'] : ['127.0.0.1', state.tailnetIp];
    },
  });

  const loops: Loop[] = [];
  const startupTasks: Promise<unknown>[] = [];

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
        log.info('{apiHost} and *.{domain} point at {ip}', { apiHost, domain, ip });
      }

      state.recordsIp = ip;
      state.recordsError = null;
    } catch (error) {
      const message = `cannot point ${apiHost} at ${ip}: ${getErrorMessage(error)}`;

      if (message !== state.recordsError) {
        state.recordsError = message;

        log.warn('{message}', { message });
      }
    }
  };

  const checkServePorts = async (ip: string): Promise<void> => {
    state.checkedServeFor = ip;

    const held = await deps.readServePorts();

    for (const port of [config.httpsPort, config.httpPort]) {
      if (held.includes(port)) {
        log.warn(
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

  const stopLoops = async () => {
    state.stopped = true;

    await Promise.all([...startupTasks, ...loops.map((loop) => loop.stop())]);
  };

  return {
    openListeners,
    listAddresses: (imp) => {
      if (listeners.readPorts().https === null) {
        return Promise.resolve([]);
      }

      const port = config.httpsPort === 443 ? '' : `:${String(config.httpsPort)}`;

      return Promise.resolve(
        collectHostLabels(imp).map((each) => ({
          kind: 'https',
          url: `https://${each.label}.${domain}${port}`,
          service: each.service,
        })),
      );
    },
    readPorts: listeners.readPorts,
    readStatus: () => ({
      certificate: certs.readStatus(),
      records:
        state.recordsIp === null && state.recordsError === null
          ? null
          : { isOk: state.recordsError === null, error: state.recordsError },
      notListening: [...sets.keys()].flatMap((set) => set.readFailures()),
    }),
    start: () => {
      state.started = true;

      const certificate = certs.load();

      if (certificate !== null) {
        setCertificate(certificate);
      }

      if (deps.readTailnet === null) {
        log.info('no tailnet; https://<imp>.{domain} answers only inside the host container', {
          domain,
        });
      }

      startupTasks.push(
        runLogged(log, 'addresses', updateAddresses),
        runLogged(log, 'renewal', runRenewal),
      );

      loops.push(
        deps.startLoop('https renewal', RENEW_INTERVAL_MS, runRenewal),
        deps.startLoop('https addresses', ADDRESS_INTERVAL_MS, updateAddresses),
      );
    },
    stopLoops,
    stop: async () => {
      const opened = [...sets.keys()];

      sets.clear();

      await Promise.all([stopLoops(), ...opened.map((set) => set.stop())]);
    },
  };
}

async function runLogged(log: Log, label: string, task: () => Promise<void>): Promise<void> {
  try {
    await task();
  } catch (error) {
    log.warn('{label}: {error}', { label, error: getErrorMessage(error) });
  }
}
