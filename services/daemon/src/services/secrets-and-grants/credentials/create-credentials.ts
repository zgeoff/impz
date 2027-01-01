import type { GithubAppConfig } from '@impz/api';
import { buildRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { InstallationTokenCache } from '../github-app/create-installation-tokens';
import type { MintFailure } from '../github-app/installation-tokens';
import type { OAuthRefresher } from '../oauth/oauth-refresher';
import { renderCredential } from '../secrets/render-credential';
import type { SecretFiles } from '../secrets/secret-files';
import { SECRET_KINDS } from '../secrets/secret-kinds';
import { listGrantedRules } from '../storage/list-granted-rules';
import type { GrantedRule, SecretTables } from '../storage/types';
import { isRequestInFilter } from './is-request-in-filter';
import { isSameGrant } from './is-same-grant';
import type { Completed, Credentials, OutgoingRequest } from './types';

interface CredentialDeps {
  readonly storage: SecretTables;
  readonly files: Pick<SecretFiles, 'read'>;

  // mints and keeps the installation tokens of github-app grants
  readonly tokens: Pick<InstallationTokenCache, 'read' | 'reject'>;

  readonly refreshAfterRejection: OAuthRefresher['refreshAfterRejection'];
}

// Drops or refreshes what stood behind a credential, and says whether another may be in place.
type Reject = () => boolean | Promise<boolean>;

export function createCredentials(deps: CredentialDeps): Credentials {
  // what a rejection needs stays here, so a caller gets no token but the one in the headers
  const rejections = new WeakMap<Completed, Reject>();

  const probeGranted = async (impID: string, host: string): Promise<boolean> => {
    const granted = await readRule(deps, impID, host);

    return granted !== undefined;
  };

  return {
    readCredential: async (impID, request) => {
      const granted = await readRule(deps, impID, request.host);

      if (granted === undefined) {
        return null;
      }

      const found =
        granted.githubApp === null
          ? findStoredCredential(deps, granted, request)
          : await readInstallationCredential(deps, granted, granted.githubApp, request);

      if (found === null || 'kind' in found) {
        return found;
      }

      const completed: Completed = {
        secret: granted.secretName,
        headers: { [granted.rule.header]: renderCredential(granted.rule, found.value) },
        origin: granted.rule.upstream ?? `https://${request.host}`,
        wantsIdentity: granted.rule.identity === true,
        isFiltered: granted.filter !== null,
      };

      rejections.set(completed, async () => {
        const isReplaced = await found.reject();

        if (!isReplaced) {
          return false;
        }

        // last, because the grant may have changed since the request went out or during the refresh
        return probeCurrent(deps, granted, request);
      });

      return completed;
    },

    rejectCredential: async (credential) => {
      const isReplaced = await rejections.get(credential)?.();

      return isReplaced ?? false;
    },

    listVariables: async (impID) => {
      const granted = await listGrantedRules(deps.storage, impID);

      return granted.length === 0 ? null : [...new Set(granted.flatMap((entry) => entry.env))];
    },

    isGranted: probeGranted,
  };
}

async function readRule(
  deps: Pick<CredentialDeps, 'storage'>,
  impID: string,
  host: string,
): Promise<GrantedRule | undefined> {
  const rules = await listGrantedRules(deps.storage, impID);

  return rules.find((granted) => granted.rule.host === host);
}

interface FoundCredential {
  readonly value: string;
  readonly reject: Reject;
}

function findStoredCredential(
  deps: CredentialDeps,
  granted: Readonly<GrantedRule>,
  request: Readonly<OutgoingRequest>,
): FoundCredential | Refused | null {
  const stored = deps.files.read(granted.valueFile);
  const credential = stored === null ? null : SECRET_KINDS[granted.kind].findCredential(stored);

  if (credential === null) {
    return null;
  }

  if (!isCovered(granted, request)) {
    return buildFilterRefusal(request);
  }

  const oauth = credential.oauth;

  return {
    value: credential.value,
    reject: () =>
      oauth !== null && deps.refreshAfterRejection(granted.secretName, oauth.refreshedAt),
  };
}

function isCovered(granted: Readonly<GrantedRule>, request: Readonly<OutgoingRequest>): boolean {
  return granted.filter === null || isRequestInFilter(granted.filter, request.method, request.path);
}

function buildFilterRefusal(request: Readonly<OutgoingRequest>): Refused {
  return buildRefused(
    'FORBIDDEN',
    `the grant for ${request.host} does not cover ${request.method} ${request.path}`,
  );
}

async function readInstallationCredential(
  deps: CredentialDeps,
  granted: Readonly<GrantedRule>,
  githubApp: Readonly<GithubAppConfig>,
  request: Readonly<OutgoingRequest>,
): Promise<FoundCredential | Refused | null> {
  // a grant from before scopes named their owner lost its scope at the upgrade
  if (granted.scope === null) {
    return buildRefused(
      'BAD_GATEWAY',
      `the grant of ${granted.secretName} names no GitHub owner; grant it again with a scope that names the owner`,
    );
  }

  if (!isCovered(granted, request)) {
    return buildFilterRefusal(request);
  }

  const secret = {
    name: granted.secretName,
    generation: granted.generation,
    valueFile: granted.valueFile,
    githubApp,
  };

  const impID = granted.impID;
  const scope = granted.scope;

  const minted = await deps.tokens.read(impID, secret, scope);

  if (minted.kind === 'failed') {
    return buildRefused('BAD_GATEWAY', describeMintFailure(minted));
  }

  // the grant may have changed while the mint ran
  if (!(await probeCurrent(deps, granted, request))) {
    return null;
  }

  return {
    value: minted.value,
    reject: () => deps.tokens.reject(impID, secret, scope, minted.value),
  };
}

function describeMintFailure(failure: Readonly<MintFailure>): string {
  return failure.status === null
    ? failure.message
    : `HTTP ${String(failure.status)}: ${failure.message}`;
}

// whether the imp still holds the grant, and its filter still covers the request
async function probeCurrent(
  deps: Pick<CredentialDeps, 'storage'>,
  granted: Readonly<GrantedRule>,
  request: Readonly<OutgoingRequest>,
): Promise<boolean> {
  const current = await readRule(deps, granted.impID, request.host);

  return current !== undefined && isSameGrant(granted, current) && isCovered(current, request);
}
