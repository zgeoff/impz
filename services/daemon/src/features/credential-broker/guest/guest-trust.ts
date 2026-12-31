import { rootCertificates } from 'node:tls';
import { getErrorMessage } from '@impz/shared';
import type { AgentDial } from '../../../core/drivers/vm/types';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { startRealTimer } from '../../../platform/process/start-real-timer';
import type { StartTimer } from '../../../platform/process/start-timer';
import { PROXY_VARIABLE } from '../../../services/programs/broker-exec-env';
import { openExecStream } from '../../../vm/agent-client/exec-stream';
import type { ExecEvent } from '../../../vm/agent-client/exec-stream';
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
  readonly vmId: string;
}

// An error's message goes into impd's log, an event and the answer to a caller, so an install throws
// only text of its own, and none that the guest wrote.
export type InstallBundle = (dial: AgentDial, input: string, imp: TrustedImp) => Promise<void>;

type TrustOutcome =
  | { readonly installed: true }
  | { readonly installed: false; readonly detail: string };

export interface GuestTrust {
  // One install for each VM, whoever asks. A failed one is forgotten, so the next caller tries again.
  readonly ensure: (imp: TrustedImp, dial: AgentDial) => Promise<TrustOutcome>;

  // for a VM that has gone; no later VM has its ID
  readonly forget: (vmID: string) => void;
}

interface GuestTrustDeps {
  readonly input: string;
  readonly install: InstallBundle;
  readonly rows: Pick<CertificateRows, 'write'>;
}

export function createGuestTrust(deps: GuestTrustDeps): GuestTrust {
  // by VM ID
  const installs = new Map<string, Promise<TrustOutcome>>();

  const runInstall = async (imp: TrustedImp, dial: AgentDial): Promise<TrustOutcome> => {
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
          { detail },
        );

      return { installed: false, detail };
    }
  };

  return {
    ensure: async (imp, dial) => {
      const known = installs.get(imp.vmId);

      if (known !== undefined) {
        return known;
      }

      const running = runInstall(imp, dial);

      installs.set(imp.vmId, running);

      const outcome = await running;

      if (!outcome.installed) {
        installs.delete(imp.vmId);
      }

      return outcome;
    },
    forget: (vmID) => {
      installs.delete(vmID);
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

  let exit: InstallExit | null;

  try {
    exit = await readInstallExit(dial, input, stop.signal);
  } catch {
    stop.signal.throwIfAborted();

    // the error that it replaces may quote what the guest's agent sent
    throw new Error("the guest's agent did not run the install");
  } finally {
    cancelTimer();
  }

  if (exit === null) {
    stop.signal.throwIfAborted();
    throw new Error('the install ended without an exit');
  }

  if (exit.signal !== 0) {
    throw new Error(`signal ${String(exit.signal)} ended the install`);
  }

  if (exit.code !== 0) {
    throw new Error(`the install exited ${String(exit.code)}`);
  }
}

type InstallExit = Extract<ExecEvent, { readonly type: 'exit' }>;

async function readInstallExit(
  dial: AgentDial,
  input: string,
  signal: AbortSignal,
): Promise<InstallExit | null> {
  const stream = await openExecStream(
    dial,
    { argv: buildInstallArgv(), tty: false, user: '0' },
    { signal },
  );

  try {
    stream.writeStdin(new TextEncoder().encode(input));
    stream.closeStdin();

    for await (const event of stream.events()) {
      if (event.type === 'exit') {
        return event;
      }
    }

    return null;
  } finally {
    stream.close();
  }
}
