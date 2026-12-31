import type { GithubAppConfig } from '@impz/api';
import type { InstallationTokenCache } from '../github-app/create-installation-tokens';
import { renderCredential } from '../secrets/render-credential';
import type { SecretFiles } from '../secrets/secret-files';
import { SECRET_KINDS } from '../secrets/secret-kinds';
import { listGrantedRules } from '../storage/list-granted-rules';
import type { GrantedRule, SecretTableSource } from '../storage/types';
import { isRequestInFilter } from './is-request-in-filter';
import { isSameGrant } from './is-same-grant';
import type { Credential, Credentials, FoundCredential, OutgoingRequest } from './types';

interface CredentialDeps {
  readonly db: SecretTableSource;
  readonly files: Pick<SecretFiles, 'read'>;

  // mints and keeps the installation tokens of github-app grants
  readonly tokens: Pick<InstallationTokenCache, 'read' | 'reject'>;
}

export function createCredentials(deps: CredentialDeps): Credentials {
  const probeGranted: Credentials['isGranted'] = async (impID, host) => {
    const granted = await readRule(deps, impID, host);

    return granted !== undefined;
  };

  return {
    readCredential: async (impID, request) => {
      const granted = await readRule(deps, impID, request.host);

      if (granted === undefined) {
        return null;
      }

      return granted.githubApp === null
        ? readStoredCredential(deps, granted, request)
        : readInstallationCredential(deps, granted, granted.githubApp, request);
    },

    listVariables: async (impID) => {
      const granted = await listGrantedRules(deps.db, impID);

      return granted.length === 0 ? null : [...new Set(granted.flatMap((entry) => entry.env))];
    },

    isGranted: probeGranted,
  };
}

async function readRule(
  deps: Pick<CredentialDeps, 'db'>,
  impID: string,
  host: string,
): Promise<GrantedRule | undefined> {
  const rules = await listGrantedRules(deps.db, impID);

  return rules.find((granted) => granted.rule.host === host);
}

function readStoredCredential(
  deps: CredentialDeps,
  granted: Readonly<GrantedRule>,
  request: Readonly<OutgoingRequest>,
): FoundCredential {
  const stored = deps.files.read(granted.valueFile);
  const credential = stored === null ? null : SECRET_KINDS[granted.kind].findCredential(stored);

  if (credential === null) {
    return null;
  }

  if (!isCovered(granted, request)) {
    return { outsideFilter: true };
  }

  return {
    ...buildCredentialBase(deps, granted, request),
    value: renderCredential(granted.rule, credential.value),
    oauth: credential.oauth,
    installation: null,
  };
}

function isCovered(granted: Readonly<GrantedRule>, request: Readonly<OutgoingRequest>): boolean {
  return granted.filter === null || isRequestInFilter(granted.filter, request.method, request.path);
}

function buildCredentialBase(
  deps: Pick<CredentialDeps, 'db'>,
  granted: Readonly<GrantedRule>,
  request: Readonly<OutgoingRequest>,
): Omit<Credential, 'value' | 'oauth' | 'installation'> {
  return {
    secretName: granted.secretName,
    header: granted.rule.header,
    upstream: granted.rule.upstream ?? null,
    identity: granted.rule.identity === true,
    isFiltered: granted.filter !== null,
    probeCurrent: async () => {
      const current = await readRule(deps, granted.impID, request.host);

      return current !== undefined && isSameGrant(granted, current) && isCovered(current, request);
    },
  };
}

async function readInstallationCredential(
  deps: CredentialDeps,
  granted: Readonly<GrantedRule>,
  githubApp: Readonly<GithubAppConfig>,
  request: Readonly<OutgoingRequest>,
): Promise<FoundCredential> {
  // a grant from before scopes named their owner lost its scope at the upgrade
  if (granted.scope === null) {
    return {
      mintFailed: {
        status: null,
        message: `the grant of ${granted.secretName} names no GitHub owner; grant it again with a scope that names the owner`,
      },
    };
  }

  if (!isCovered(granted, request)) {
    return { outsideFilter: true };
  }

  const secret = {
    name: granted.secretName,
    generation: granted.generation,
    valueFile: granted.valueFile,
    githubApp,
  };

  const impID = granted.impID;
  const scope = granted.scope;
  const base = { ...buildCredentialBase(deps, granted, request), oauth: null };

  const minted = await deps.tokens.read(impID, secret, scope);

  if (minted.kind === 'failed') {
    return { mintFailed: { status: minted.status, message: minted.message } };
  }

  // the grant may have changed while the mint ran
  const isCurrent = await base.probeCurrent();

  if (!isCurrent) {
    return null;
  }

  return {
    ...base,
    value: renderCredential(granted.rule, minted.value),
    installation: {
      token: minted.value,
      reject: (canRetry) =>
        deps.tokens.reject(impID, secret, scope, { token: minted.value, canRetry }),
    },
  };
}
