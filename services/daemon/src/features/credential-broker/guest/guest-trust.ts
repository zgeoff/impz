import { rootCertificates } from 'node:tls';
import { getErrorMessage } from '@impz/shared';
import type { ProgramEvent } from '../../../services/programs/types';
import type { GuestDial, GuestLog, StartTimer } from '../types';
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
    `HTTPS_PROXY=${input.proxyUrl}`,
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
export type InstallBundle = (dial: GuestDial, input: string, imp: TrustedImp) => Promise<void>;

type TrustOutcome =
  | { readonly installed: true }
  | { readonly installed: false; readonly detail: string };

export interface GuestTrust {
  // One install for each VM, whoever asks. A failed one is forgotten, so the next caller tries again.
  readonly ensure: (imp: TrustedImp, dial: GuestDial) => Promise<TrustOutcome>;

  // for a VM that has gone; no later VM has its ID
  readonly forget: (vmID: string) => void;
}

interface GuestTrustDeps {
  readonly input: string;
  readonly install: InstallBundle;
  readonly rows: Pick<CertificateRows, 'write'>;
  readonly log: Pick<GuestLog, 'debug' | 'warn'>;
}

export function createGuestTrust(deps: GuestTrustDeps): GuestTrust {
  // by VM ID
  const installs = new Map<string, Promise<TrustOutcome>>();

  const runInstall = async (imp: TrustedImp, dial: GuestDial): Promise<TrustOutcome> => {
    try {
      await deps.install(dial, deps.input, imp);

      await writeRow(deps, imp);

      return { installed: true };
    } catch (error) {
      const detail = getErrorMessage(error);

      deps.log.warn(
        'broker CA not installed, so programs get no broker variables until it is: {detail}',
        { imp: imp.name, detail },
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
async function writeRow(deps: GuestTrustDeps, imp: TrustedImp): Promise<void> {
  try {
    const refused = await deps.rows.write(imp.id);

    if (refused !== null) {
      deps.log.debug('the broker CA is installed, and its row is refused: {code}', {
        imp: imp.name,
        code: refused.code,
      });
    }
  } catch (error) {
    deps.log.warn('the broker CA is installed, and its row is not written: {error}', {
      imp: imp.name,
      error: getErrorMessage(error),
    });
  }
}

interface InstallRequest {
  readonly argv: readonly string[];
  readonly tty: false;
  readonly user: string;
}

// the running install, as the guest's agent streams it
interface InstallStream {
  readonly writeStdin: (data: Uint8Array) => void;
  readonly closeStdin: () => void;
  readonly events: () => AsyncIterable<ProgramEvent>;
  readonly close: () => void;
}

interface BundleInstallDeps {
  readonly openExec: (
    dial: GuestDial,
    request: InstallRequest,
    timing: Readonly<{ signal: AbortSignal }>,
  ) => Promise<InstallStream>;
  readonly startTimer: StartTimer;
  readonly timeoutMs?: number;
}

export async function runBundleInstall(
  dial: GuestDial,
  input: string,
  deps: BundleInstallDeps,
): Promise<void> {
  const timeoutMs = deps.timeoutMs ?? INSTALL_TIMEOUT_MS;

  const stop = new AbortController();

  const cancelTimer = deps.startTimer(() => {
    stop.abort(new Error(`the install did not finish within ${String(timeoutMs)} ms`));
  }, timeoutMs);

  let exit: InstallExit | null;

  try {
    const stream = await deps.openExec(
      dial,
      { argv: buildInstallArgv(), tty: false, user: '0' },
      { signal: stop.signal },
    );

    exit = await readInstallExit(stream, input);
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

type InstallExit = Extract<ProgramEvent, { readonly type: 'exit' }>;

async function readInstallExit(stream: InstallStream, input: string): Promise<InstallExit | null> {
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
