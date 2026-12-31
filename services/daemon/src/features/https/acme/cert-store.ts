import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import * as z from 'zod';
import type { Log } from '../../../core/tables/types';
import type { TxtReceipt } from '../dns/dns-provider';
import type { WriteFile } from '../types';

export interface Certificate {
  readonly keyPem: string;
  readonly chainPem: string;
}

// kept so a restart does not retry at once and run into the CA's limit on
// failed validations
export interface AttemptState {
  readonly failures: number;
  readonly lastAttemptAt: number | null;
  readonly lastError: string | null;
}

const AttemptStateSchema = z.object({
  failures: z.int().nonnegative(),
  lastAttemptAt: z.number().nullable(),
  lastError: z.string().nullable(),
});

const TxtValueSchema = z.object({
  fqdn: z.string(),
  value: z.string(),
  scope: z.string().optional(),
  id: z.string().optional(),
});

const PendingTxtSchema = z.object({ pendingTxt: z.array(TxtValueSchema).optional() });

interface AcmeAccount {
  readonly directoryUrl: string;
  readonly url: string;
  readonly keyPem: string;
}

const AccountSchema = z.object({ directoryUrl: z.string(), url: z.string(), keyPem: z.string() });

// the layout an impd up to v0.1.1 wrote: the key in account.key, the URL
// alone in account.json
const LegacyAccountSchema = z.object({ directoryUrl: z.string(), url: z.string() });
const NO_ATTEMPTS: AttemptState = { failures: 0, lastAttemptAt: null, lastError: null };

export interface CertStore {
  readonly readCertificate: () => Certificate | null;
  readonly writeCertificate: (certificate: Certificate) => void;

  readonly readAccount: (directoryUrl: string) => AcmeAccount | null;
  readonly writeAccount: (account: AcmeAccount) => void;
  readonly readAttempts: () => AttemptState;
  readonly writeAttempts: (state: AttemptState) => void;
  readonly readPendingTxt: () => readonly TxtReceipt[];
  readonly writePendingTxt: (records: readonly TxtReceipt[]) => void;
}

interface CertStoreDeps {
  readonly writeFile: WriteFile;
  readonly log: Pick<Log, 'info'>;
}

export function createCertStore(dataDir: string, deps: CertStoreDeps): CertStore {
  const directory = join(dataDir, 'tls');
  const certificatePath = join(directory, 'certificate.pem');
  const attemptsPath = join(directory, 'attempts.json');
  const accountPath = join(directory, 'account.json');
  const legacyKeyPath = join(directory, 'account.key');
  const warned = { account: false };

  const write = (path: string, content: string): void => {
    mkdirSync(directory, { recursive: true, mode: 0o700 });

    deps.writeFile(path, content, { mode: 0o600 });
  };

  const readAttemptFile = (): unknown => {
    const text = readIfExists(attemptsPath);

    return text === null ? null : parseJson(text);
  };

  const readAttempts = (): AttemptState => {
    const parsed = AttemptStateSchema.safeParse(readAttemptFile());

    return parsed.success ? parsed.data : NO_ATTEMPTS;
  };

  const readPendingTxt = (): readonly TxtReceipt[] => {
    const parsed = PendingTxtSchema.safeParse(readAttemptFile());

    return parsed.success ? (parsed.data.pendingTxt ?? []) : [];
  };

  const writeAttemptFile = (state: AttemptState, pendingTxt: readonly TxtReceipt[]): void => {
    const saved = pendingTxt.length === 0 ? state : { ...state, pendingTxt };

    write(attemptsPath, `${JSON.stringify(saved)}\n`);
  };

  const readStoredAccount = (directoryUrl: string): AcmeAccount | null => {
    const text = readIfExists(accountPath);

    if (text === null) {
      return null;
    }

    const json = parseJson(text);
    const account = AccountSchema.safeParse(json);

    if (account.success) {
      return account.data;
    }

    const legacy = LegacyAccountSchema.safeParse(json);
    const legacyKey = readIfExists(legacyKeyPath);

    if (legacy.success && legacyKey !== null && legacy.data.directoryUrl === directoryUrl) {
      const migrated = { ...legacy.data, keyPem: legacyKey };

      write(accountPath, `${JSON.stringify(migrated)}\n`);

      return migrated;
    }

    if (!legacy.success && !warned.account) {
      warned.account = true;

      deps.log.info('{accountPath} does not parse; making a new ACME account', { accountPath });
    }

    return null;
  };

  return {
    readCertificate: () => {
      const pem = readIfExists(certificatePath);

      return pem === null ? null : splitCertificate(pem);
    },
    writeCertificate: (certificate) => {
      // one file for both, so a crash never pairs a key with the wrong certificate
      write(
        certificatePath,
        `${certificate.keyPem.trimEnd()}\n${certificate.chainPem.trimEnd()}\n`,
      );
    },
    readAccount: (directoryUrl) => {
      const account = readStoredAccount(directoryUrl);

      rmSync(legacyKeyPath, { force: true });

      return account?.directoryUrl === directoryUrl ? account : null;
    },
    writeAccount: (account) => {
      write(accountPath, `${JSON.stringify(account)}\n`);
    },
    readAttempts,
    writeAttempts: (state) => {
      writeAttemptFile(state, readPendingTxt());
    },
    readPendingTxt,
    writePendingTxt: (records) => {
      writeAttemptFile(readAttempts(), records);
    },
  };
}

function readIfExists(path: string): string | null {
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const PEM_BLOCK = /-----BEGIN (?<label>[A-Z ]+)-----[\s\S]+?-----END \k<label>-----\n?/gu;

function splitCertificate(pem: string): Certificate | null {
  const blocks = [...pem.matchAll(PEM_BLOCK)];
  const key = blocks.find((block) => block.groups?.['label']?.endsWith('PRIVATE KEY') === true);
  const chain = blocks.filter((block) => block.groups?.['label'] === 'CERTIFICATE');

  if (key === undefined || chain.length === 0) {
    return null;
  }

  return {
    keyPem: key[0].trimEnd(),
    chainPem: chain.map((block) => block[0].trimEnd()).join('\n'),
  };
}
