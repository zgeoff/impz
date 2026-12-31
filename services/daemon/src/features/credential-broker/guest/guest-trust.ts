import { randomUUID } from 'node:crypto';
import { rootCertificates } from 'node:tls';
import { getErrorMessage } from '@impz/shared';
import type { AgentDial } from '../../../core/drivers/vm/types';
import { buildExitError } from '../../../platform/process/build-exit-error';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { startRealTimer } from '../../../platform/process/start-real-timer';
import type { StartTimer } from '../../../platform/process/start-timer';
import { PROXY_VARIABLE } from '../../../services/programs/broker-exec-env';
import { openExecStream } from '../../../vm/agent-client/exec-stream';
import type { CertificateRows } from './create-certificate-rows';
import installScript from './install-broker-ca.sh' with { type: 'text' };

const GUEST_BUNDLE_PATH = '/etc/imp/broker-ca.pem';

// where distros keep their root bundle: Debian, Ubuntu, Alpine and Arch;
// Fedora and RHEL; openSUSE; the BSD-style name some images use
const GUEST_ROOT_PATHS = [
  '/etc/ssl/certs/ca-certificates.crt',
  '/etc/pki/tls/certs/ca-bundle.crt',
  '/etc/ssl/ca-bundle.pem',
  '/etc/ssl/cert.pem',
];

const ROOTS_MARKER = '# imp: host roots';

const CA_VARIABLES = [
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
  'GIT_SSL_CAINFO',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
];

const INSTALL_TIMEOUT_MS = 10_000;

export interface BrokerEnvInput {
  readonly proxyUrl: string;
  readonly placeholders: readonly string[];
  readonly placeholder: string;
}

export function buildBrokerEnv(input: BrokerEnvInput): readonly string[] {
  const local = 'localhost,127.0.0.1,::1';

  // both spellings, since tools disagree on which they read
  return [
    `${PROXY_VARIABLE}=${input.proxyUrl}`,
    `https_proxy=${input.proxyUrl}`,
    `NO_PROXY=${local}`,
    `no_proxy=${local}`,

    // Node's own fetch reads the proxy variables only with this set
    'NODE_USE_ENV_PROXY=1',
    ...CA_VARIABLES.map((name) => `${name}=${GUEST_BUNDLE_PATH}`),
    ...input.placeholders.map((name) => `${name}=${input.placeholder}`),
  ];
}

export function buildInstallInput(caPem: string): string {
  return `${caPem.trim()}\n${ROOTS_MARKER}\n${rootCertificates.join('\n')}\n`;
}

/* @internal */
export function buildInstallArgv(
  target = GUEST_BUNDLE_PATH,
  rootPaths: readonly string[] = GUEST_ROOT_PATHS,
): string[] {
  // each path goes to the script as an argument, never into its text
  return ['/bin/sh', '-c', installScript, 'install-broker-ca', target, ROOTS_MARKER, ...rootPaths];
}

export interface TrustedImp {
  readonly id: string;
  readonly name: string;

  readonly vmId: string | null;
}

export type InstallBundle = (dial: AgentDial, input: string, imp: TrustedImp) => Promise<void>;

type TrustOutcome =
  | { readonly installed: true }
  | { readonly installed: false; readonly detail: string };

export interface GuestTrust {
  readonly ensure: (imp: TrustedImp, dial: AgentDial) => Promise<TrustOutcome>;

  readonly observe: (imp: Readonly<TrustedImp & { readonly state: string }>) => void;

  readonly forgetExcept: (impIds: ReadonlySet<string>) => void;
  readonly forget: (impId: string) => void;
}

interface Boot {
  readonly vmId: string | null;
  readonly id: string;
}

interface GuestTrustDeps {
  readonly input: string;
  readonly install: InstallBundle;
  readonly rows: Pick<CertificateRows, 'write'>;
}

export function createGuestTrust(deps: GuestTrustDeps): GuestTrust {
  // a boot is an ID impd mints for each launch, so a new VM is a new boot
  const boots = new Map<string, Boot>();
  const installs = new Map<string, { readonly boot: string; done: Promise<TrustOutcome> }>();

  const readBoot = (imp: TrustedImp): Boot => {
    const known = boots.get(imp.id);

    if (known !== undefined && known.vmId === imp.vmId) {
      return known;
    }

    const boot = { vmId: imp.vmId, id: randomUUID() };

    boots.set(imp.id, boot);

    return boot;
  };

  const removeImp = (impId: string): void => {
    boots.delete(impId);
    installs.delete(impId);
  };

  return {
    ensure: (imp, dial) => {
      const boot = readBoot(imp);
      const known = installs.get(imp.id);

      if (known?.boot === boot.id) {
        return known.done;
      }

      const entry = {
        boot: boot.id,
        done: Promise.resolve<TrustOutcome>({
          installed: false,
          detail: 'the install has not run',
        }),
      };

      const runInstall = async (): Promise<TrustOutcome> => {
        try {
          await deps.install(dial, deps.input, imp);

          await writeRow(deps.rows, imp);

          return { installed: true };
        } catch (error) {
          const detail = getErrorMessage(error);

          getImpdLogger('imps')
            .with({ imp: imp.name })
            .warning(
              'broker CA not installed, so programs get no broker variables until it is: {detail}',
              {
                detail,
              },
            );

          if (installs.get(imp.id) === entry) {
            installs.delete(imp.id);
          }

          return { installed: false, detail };
        }
      };

      entry.done = runInstall();

      installs.set(imp.id, entry);

      return entry.done;
    },
    observe: (imp) => {
      if (imp.vmId === null || imp.state !== 'running') {
        removeImp(imp.id);

        return;
      }

      readBoot(imp);
    },
    forget: (impId) => {
      removeImp(impId);
    },
    forgetExcept: (impIds) => {
      for (const id of boots.keys()) {
        if (!impIds.has(id)) {
          removeImp(id);
        }
      }

      for (const id of installs.keys()) {
        if (!impIds.has(id)) {
          removeImp(id);
        }
      }
    },
  };
}

// The guest has the certificate whether or not its row is written, and a row that isn't written costs
// one more install at the next start, so the install counts as done.
async function writeRow(rows: GuestTrustDeps['rows'], imp: TrustedImp): Promise<void> {
  try {
    const refused = await rows.write(imp.id);

    if (refused !== null) {
      getImpdLogger('imps')
        .with({ imp: imp.name })
        .debug('the broker CA is installed, and its row is refused: {code}', {
          code: refused.code,
        });
    }
  } catch (error) {
    getImpdLogger('imps')
      .with({ imp: imp.name })
      .warning('the broker CA is installed, and its row is not written: {error}', {
        error: getErrorMessage(error),
      });
  }
}

// the guest writes it, and it goes into the event of a failed set-up
const MAX_STDERR_LENGTH = 4096;

interface BundleInstallOptions {
  readonly timeoutMs?: number;

  readonly startTimer?: StartTimer;
}

export async function runBundleInstall(
  dial: AgentDial,
  input: string,
  options: Readonly<BundleInstallOptions> = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? INSTALL_TIMEOUT_MS;
  const startTimer = options.startTimer ?? startRealTimer;

  const stop = new AbortController();

  const cancelTimer = startTimer(() => {
    stop.abort(new Error(`the install did not finish within ${String(timeoutMs)} ms`));
  }, timeoutMs);

  let stream: Awaited<ReturnType<typeof openExecStream>> | undefined;

  try {
    stream = await openExecStream(
      dial,
      { argv: buildInstallArgv(), tty: false, user: '0' },
      { signal: stop.signal },
    );

    stream.writeStdin(new TextEncoder().encode(input));
    stream.closeStdin();

    let stderr = '';

    for await (const event of stream.events()) {
      if (event.type === 'stderr') {
        stderr = (stderr + new TextDecoder().decode(event.data)).slice(0, MAX_STDERR_LENGTH);
      } else if (event.type === 'exit') {
        if (event.code !== 0 || event.signal !== 0) {
          throw buildExitError(['the install'], { exitCode: event.code, stderr });
        }

        return;
      }
    }

    stop.signal.throwIfAborted();
    throw new Error('the install ended without an exit');
  } finally {
    cancelTimer();
    stream?.close();
  }
}
