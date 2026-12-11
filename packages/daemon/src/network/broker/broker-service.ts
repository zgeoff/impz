import type { Socket } from 'node:net';
import { join } from 'node:path';
import { formatImpRef } from '@impz/api';
import type {
  AuditEntry,
  EgressMode,
  Grant,
  GrantNotCopied,
  IdentityTrustDocument,
  RefusedRequest,
  Secret,
  SecretAdd,
  SecretAdded,
} from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { match } from 'ts-pattern';
import type { GuestAttribution } from '../../host-net/attribution/types';
import type { GuestNetwork, SlotLease } from '../../host-net/leases/types';
import { deriveSlotAddress } from '../../host-net/net/derive-slot-address';
import type { ReachPolicy } from '../../host-net/net/reach-policy';
import type { BrokerExecEnv } from '../../imps/exec/broker-exec-env';
import {
  createCheckedGrant,
  listGrantNames,
  listGrantedRules,
  listGrants,
  readSecret,
  removeCheckedGrant,
} from '../../platform/db/create-checked-grant';
import type {
  GrantAuthority,
  GrantClash,
  GrantOptions,
} from '../../platform/db/create-checked-grant';
import { createForkGrants } from '../../platform/db/create-fork-grants';
import type { ForkAuthority } from '../../platform/db/create-fork-grants';
import { isSameGrantScope } from '../../platform/db/is-same-grant-scope';
import { listAllGrantedRules } from '../../platform/db/list-all-granted-rules';
import { listImps } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { AuditedImpRef } from '../../platform/db/list-visible-rows';
import type { ImpDatabase } from '../../platform/db/open-database';
import { formatImpTarget, readImpByTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import type { LiveGuard } from '../../platform/db/types';
import { listAuditEntries, listRefusedRequests } from '../../platform/db/write-audit-entry';
import { buildCredentialGoneError } from '../../platform/errors/build-credential-gone-error';
import {
  buildConflictError,
  buildForbiddenError,
  buildMovingError,
  buildNotFoundError,
} from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { sendWithCA } from '../../platform/http/send-with-ca';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { TickerTimer } from '../../platform/process/ticker';
import type { AgentDial } from '../../vm/imps-contract/agent-dial';
import type { NetworkConfig } from '../network-config';
import {
  buildBrokerEnv,
  buildInstallInput,
  createGuestTrust,
  runBundleInstall,
} from './guest/guest-trust';
import type { InstallBundle, TrustedImp } from './guest/guest-trust';
import type { Identity } from './identity/load-or-create-identity';
import { loadOrCreateIdentity } from './identity/load-or-create-identity';
import { createBrokerProxy } from './proxy/create-broker-proxy';
import { createInstallationTokens } from './secrets/create-installation-tokens';
import { createSecretStore } from './secrets/create-secret-store';
import { createOAuthRefresher } from './secrets/oauth-refresher';
import type { OAuthFetch } from './secrets/post-for-answer';
import { removeStaleSecretFiles } from './secrets/remove-stale-secret-files';
import { PLACEHOLDER, listPlaceholderEnv } from './secrets/render-credential';
import { rewriteGithubAppFiles } from './secrets/rewrite-github-app-files';
import { createSecretFiles } from './secrets/secret-files';
import type { SecretFiles } from './secrets/secret-files';
import { loadOrCreateBrokerCa } from './tls/broker-ca';
import type { ResolveUpstream, UpstreamFetch } from './tls/create-forwarder';

interface ForkGrantsReport {
  readonly notCopied: readonly GrantNotCopied[];
  readonly error: string | null;
}

interface ForkEnd {
  readonly id: string;
  readonly name: string;
}

export interface BrokerService {
  readonly addSecret: (input: Readonly<SecretAdd>, guard?: LiveGuard) => Promise<SecretAdded>;
  readonly listSecrets: (canSee: (impId: string) => boolean) => Promise<Secret[]>;

  readonly refreshSecret: (name: string, guard?: LiveGuard) => Promise<Secret>;
  readonly deleteSecret: (name: string, guard?: LiveGuard) => Promise<void>;
  readonly readSecretGeneration: (name: string) => Promise<string | null>;

  readonly addGrant: (
    target: ImpTarget,
    secretName: string,
    authority?: Readonly<GrantAuthority> | null,
    options?: Readonly<GrantOptions>,
  ) => Promise<void>;
  readonly removeGrant: (
    target: ImpTarget,
    secretName: string,
    authority?: Readonly<GrantAuthority> | null,
    guard?: LiveGuard,
  ) => Promise<void>;
  readonly listGrants: (target: ImpTarget) => Promise<string[]>;

  readonly listGrantDetails: (target: ImpTarget) => Promise<Grant[]>;

  readonly listAudit: (
    impId: string | null,
    limit: number,
    isVisible: ((imp: AuditedImpRef) => boolean) | null,
  ) => Promise<AuditEntry[]>;

  readonly listRefused: (
    impId: string | null,
    limit: number,
    isVisible: ((imp: AuditedImpRef) => boolean) | null,
  ) => Promise<RefusedRequest[]>;

  readonly createForkGrants: (
    source: Readonly<ForkEnd>,
    fork: Readonly<ForkEnd>,
    authority: Readonly<ForkAuthority> | null,
  ) => Promise<ForkGrantsReport>;

  readonly readExecEnv: (imp: ImpRecord, dial: AgentDial) => Promise<BrokerExecEnv>;

  readonly applyGrants: () => Promise<void>;

  // Forgets the imp's trust and drops the proxy state of the lease, whatever its grants say, so a
  // slot's next lease starts with none of it; idempotent.
  readonly forgetLease: (lease: Pick<SlotLease, 'leaseId' | 'impId'>) => Promise<void>;

  // whether the lease has refused requests counted against its budget this second
  readonly hasRefusalCount: (leaseId: string) => boolean;

  // Closes the connections from a guest's address, and returns once those that waited to be
  // accepted have been; none when the broker is not listening.
  readonly drainSource: (address: string) => Promise<void>;

  readonly isGranted: (impId: string, host: string) => Promise<boolean>;

  readonly closeTunnels: (impId: string, keep: (host: string) => boolean) => void;

  // null: the feature is off
  readonly readIdentityIssuer: () => string | null;

  // These two refuse while the feature is off.
  readonly readIdentityDocument: () => IdentityTrustDocument;
  readonly stageIdentityKey: (at: Date) => IdentityTrustDocument;

  readonly listen: (port: number) => Promise<number>;
  readonly stop: () => Promise<void>;
}

export interface BrokerDeps {
  readonly config: NetworkConfig;
  readonly db: ImpDatabase;

  readonly installBundle?: InstallBundle;
  readonly fetch?: UpstreamFetch;
  readonly oauthFetch?: OAuthFetch;
  readonly now?: () => number;
  readonly timer?: TickerTimer | undefined;

  readonly resolveTunnelTarget?: (host: string, mode: EgressMode) => Promise<string>;
  readonly dialTunnel?: (address: string, port: number) => Socket;

  readonly reach: ReachPolicy;
  readonly resolveUpstream: ResolveUpstream;
  readonly secretFiles?: SecretFiles;

  // the broker front refuses a guest with no open lease, and reads its lease again after each
  // CONNECT head
  readonly attribution: Pick<GuestAttribution, 'attributeConnection'>;

  // The gateway address that a slot's guest knows comes from the slot's lease; with namespaces on
  // it is the inside link's, which the namespace maps to the broker.
  readonly findLease: GuestNetwork['findLease'];
}

const FORK_SKIP_CAUSES: Readonly<Record<GrantNotCopied['reason'], string>> = {
  'not-grantable': 'the caller may not grant it',
  clash: 'it has another credential for that host',
  'no-secret': 'the secret is gone',
};

const FORK_TOKEN_GONE =
  "the token behind this fork was removed, so it got none of the source's grants";

const FORK_COPY_FAILED =
  "the source's grants could not be copied, so the fork has none; impd's log has the cause";

export async function createBroker(deps: BrokerDeps): Promise<BrokerService> {
  const config = deps.config;
  const db = deps.db;
  const now = deps.now ?? Date.now;

  const ca = await loadOrCreateBrokerCa(join(config.dataDir, 'broker', 'ca'), now);

  const files = deps.secretFiles ?? createSecretFiles(config.dataDir);

  const identity =
    config.identityIssuer === null
      ? null
      : loadOrCreateIdentity({
          directory: join(config.dataDir, 'broker', 'identity'),
          issuer: config.identityIssuer,
          now,
          timer: deps.timer,
        });

  await removeStaleSecretFiles(db, files, new Date(now()));
  await rewriteGithubAppFiles(db, files);

  const resolveUpstream = deps.resolveUpstream;

  const trust = createGuestTrust(
    buildInstallInput(ca.certPem),
    deps.installBundle ?? ((dial, input) => runBundleInstall(dial, input)),
  );

  const unwatch = db.log.subscribe((event) => {
    if (event.ev === 'ImpAdded' || event.ev === 'ImpChanged') {
      trust.observe(event.imp);
    }
  });

  const refresher = createOAuthRefresher({
    db,
    files,
    resolveUpstream,
    ...(deps.oauthFetch !== undefined && { fetch: deps.oauthFetch }),
    ...(deps.now !== undefined && { now: deps.now }),
    timer: deps.timer,
  });

  const tokens = createInstallationTokens({
    db,
    files,
    target: {
      send: deps.oauthFetch ?? sendWithCA,
      resolveUpstream,
      timeoutMs: 30_000,
    },
    now,
    withLock: refresher.withLock,
  });

  const proxy = createBrokerProxy({
    config,
    db,
    files,
    now,
    ca,
    resolveUpstream,
    fetch: deps.fetch,
    resolveTunnelTarget: deps.resolveTunnelTarget,
    dialTunnel: deps.dialTunnel,
    reach: deps.reach,
    identity,
    refreshAfterRejection: refresher.refreshAfterRejection,
    tokens,
    attribution: deps.attribution,
    findLease: deps.findLease,
  });

  const requireImp = async (target: ImpTarget): Promise<ImpRecord> => {
    const imp = await readImpByTarget(db, target);

    if (imp === undefined) {
      throw buildNotFoundError('imp', formatImpTarget(target));
    }

    return imp;
  };

  refresher.start();

  const applyGrants = async (): Promise<void> => {
    try {
      const [granted, imps] = await Promise.all([listAllGrantedRules(db), listImps(db)]);

      const live = new Set(granted.map((entry) => `${entry.impId}\n${entry.rule.host}`));

      await proxy.prune(
        (key) =>
          live.has(`${key.impId}\n${key.host}`) &&
          deps.findLease({ leaseId: key.leaseId }) !== null,
      );

      tokens.prune((impId, secretName, generation, scope) =>
        granted.some(
          (grant) =>
            grant.impId === impId &&
            grant.secretName === secretName &&
            grant.generation === generation &&
            isSameGrantScope(grant.scope, scope),
        ),
      );

      trust.forgetExcept(new Set(imps.map((imp) => imp.id)));
    } catch (error) {
      getImpdLogger('broker').warning('could not apply grants: {error}', {
        error: getErrorMessage(error),
      });
    }
  };

  // Resolves once the proxy has closed the lease's connections and its servers take no more, so a
  // lease's release waits for that; a request that an upstream still holds open ends on its own.
  const forgetLease = async (lease: Pick<SlotLease, 'leaseId' | 'impId'>): Promise<void> => {
    trust.forget(lease.impId);

    await proxy.prune((key) => key.leaseId !== lease.leaseId);
  };

  const secrets = createSecretStore({
    db,
    files,
    refresher,
    tokens,
    applyGrants,
    isIdentityOn: identity !== null,
    now,
  });

  return {
    addSecret: secrets.addSecret,
    listSecrets: secrets.listSecrets,
    refreshSecret: secrets.refreshSecret,
    deleteSecret: secrets.removeSecret,

    // Never cached: a secret's name can come to mean another secret than the
    // one a token was given.
    readSecretGeneration: async (name) => {
      const secret = await readSecret(db, name);

      return secret?.generation ?? null;
    },

    addGrant: async (target, secretName, authority, options) => {
      const imp = await requireImp(target);

      const impName = formatImpRef(imp);

      if (imp.moveState === 'sending' || imp.moveState === 'moved') {
        throw buildMovingError(impName);
      }

      const outcome = await createCheckedGrant(db, {
        impId: imp.id,
        secretName,
        authority: authority ?? null,
        filter: options?.filter,
        generation: options?.generation,
        scope: options?.scope,
        binding: options?.binding,
        repoPins: options?.repoPins,
        isUnscopedRestore: options?.isUnscopedRestore,
        guard: options?.guard,
        onGranted: (written) => {
          tokens.dropSuperseded(imp.id, secretName, written);
        },
      });

      if (outcome.kind === 'granted') {
        await applyGrants();

        return;
      }

      throw match(outcome)
        .with({ kind: 'no-secret' }, () => buildNotFoundError('secret', secretName))
        .with({ kind: 'no-token' }, () => buildCredentialGoneError())
        .with({ kind: 'generation-changed' }, () => buildGenerationChangedError(secretName))
        .with({ kind: 'not-grantable' }, () => buildStaleError(secretName))
        .with({ kind: 'binding-changed' }, () => buildBindingChangedError(impName, secretName))
        .with({ kind: 'scope-missing' }, () => buildScopeMissingError(secretName))
        .with({ kind: 'scope-kind' }, (refused) =>
          buildScopeKindError(secretName, refused.secretKind, refused.scopeKind),
        )
        .with({ kind: 'clash' }, (refused) => buildClashError(impName, secretName, refused.clash))
        .exhaustive();
    },

    removeGrant: async (target, secretName, authority, guard) => {
      const imp = await requireImp(target);

      const impName = formatImpRef(imp);

      if (imp.moveState !== null) {
        throw buildMovingError(impName);
      }

      const outcome = await removeCheckedGrant(db, imp.id, secretName, {
        authority: authority ?? null,
        ...(guard !== undefined && { guard }),
        onRevoked: () => {
          tokens.dropSuperseded(imp.id, secretName, null);
        },
      });

      if (outcome.kind !== 'revoked') {
        throw match(outcome)
          .with({ kind: 'no-token' }, () => buildCredentialGoneError())
          .with({ kind: 'not-grantable' }, () => buildStaleError(secretName))
          .with({ kind: 'no-grant' }, () => buildNotFoundError('grant', `${impName}/${secretName}`))
          .exhaustive();
      }

      await applyGrants();
    },

    listGrants: async (target) => {
      const imp = await requireImp(target);

      return listGrantNames(db, imp.id);
    },

    listGrantDetails: async (target) => {
      const imp = await requireImp(target);

      return listGrants(db, imp.id);
    },

    listAudit: (impId, limit, isVisible) =>
      listAuditEntries(db, impId, Math.min(limit, 1000), isVisible),

    listRefused: (impId, limit, isVisible) =>
      listRefusedRequests(db, impId, Math.min(limit, 1000), isVisible),

    createForkGrants: async (source, fork, authority) => {
      try {
        const outcome = await createForkGrants(db, source.id, fork.id, authority);

        if (outcome.kind === 'no-token') {
          getImpdLogger('imps')
            .with({ imp: fork.name })
            .info('forked without the grants of {name}: the token was removed', {
              name: source.name,
            });

          return { notCopied: [], error: FORK_TOKEN_GONE };
        }

        for (const skipped of outcome.notCopied) {
          getImpdLogger('imps')
            .with({ imp: fork.name })
            .info('forked without grant {secret} of {name}: {cause}', {
              secret: skipped.secret,
              name: source.name,
              cause: FORK_SKIP_CAUSES[skipped.reason],
            });
        }

        return { notCopied: outcome.notCopied, error: null };
      } catch (error) {
        getImpdLogger('imps')
          .with({ imp: fork.name })
          .warning('forked without the grants of {name}: {error}', {
            name: source.name,
            error: getErrorMessage(error),
          });

        return { notCopied: [], error: FORK_COPY_FAILED };
      }
    },

    readExecEnv: async (imp, dial) => {
      const granted = await listGrantedRules(db, imp.id);

      if (granted.length === 0) {
        return { kind: 'ungranted' };
      }

      const trusted: TrustedImp = { id: imp.id, name: imp.name, vmId: imp.vmId };

      const outcome = await trust.ensure(trusted, dial);

      if (!outcome.installed) {
        return { kind: 'untrusted', detail: outcome.detail };
      }

      const gateway =
        deps.findLease({ slot: imp.slot })?.link.gateway ??
        deriveSlotAddress(imp.slot, { subnet: config.subnet, portBase: config.portBase }).hostIp;

      const env = buildBrokerEnv({
        proxyUrl: `http://${gateway}:${String(proxy.getPort())}`,
        placeholders: listPlaceholderEnv(granted.map((entry) => entry.env)),
        placeholder: PLACEHOLDER,
      });

      return { kind: 'ready', env };
    },

    applyGrants,
    forgetLease,
    hasRefusalCount: proxy.hasRefusalCount,
    drainSource: proxy.drainSource,

    readIdentityIssuer: () => identity?.issuer ?? null,

    readIdentityDocument: () => requireIdentity(identity).readDocument(),

    stageIdentityKey: (at) => {
      const live = requireIdentity(identity);
      const outcome = live.stageKey(Math.floor(at.getTime() / 1000));

      if (outcome.kind === 'staged') {
        return live.readDocument();
      }

      throw match(outcome)
        .with(
          { kind: 'already-staged' },
          () =>
            new ImpdError('CONFLICT', {
              message:
                'a key change is already staged; it has no cancel, and the next stage waits for its switch time',
            }),
        )
        .with(
          { kind: 'not-in-future' },
          () => new ImpdError('BAD_REQUEST', { message: 'the switch time must be in the future' }),
        )
        .exhaustive();
    },

    closeTunnels: proxy.closeTunnels,

    isGranted: proxy.isGranted,

    listen: proxy.listen,

    stop: async () => {
      unwatch();
      identity?.stop();

      await refresher.stop();
      await proxy.stop();
    },
  };
}

function buildGenerationChangedError(secretName: string) {
  return buildConflictError(
    'secret',
    secretName,
    `secret ${secretName} was rebound or deleted since its generation was read`,
  );
}

function buildStaleError(secretName: string) {
  return buildForbiddenError(
    `secret ${secretName} is not one this caller may grant`,
    'not_grantable',
  );
}

function buildBindingChangedError(impName: string, secretName: string) {
  return buildConflictError(
    'grant',
    `${impName}/${secretName}`,
    `secret ${secretName} has another client ID, installation ID or permission set than the one the grant was made under`,
  );
}

function buildScopeMissingError(secretName: string) {
  return new ImpdError('BAD_REQUEST', {
    message: `secret ${secretName} is a github-app secret, so its grant needs a scope: send scope, or pass --repos to impz grant (--repos widgets,gadgets, or --repos all)`,
  });
}

function buildScopeKindError(secretName: string, secretKind: string, scopeKind: string) {
  return new ImpdError('BAD_REQUEST', {
    message: `scope is for a ${scopeKind} secret, but ${secretName} is a ${secretKind} secret, which takes no scope; leave scope out`,
  });
}

function buildClashError(impName: string, secretName: string, clash: Readonly<GrantClash>) {
  return buildConflictError(
    'grant',
    `${impName}/${secretName}`,
    `secret ${clash.secretName} already gives ${impName} a credential for ${clash.host}`,
  );
}

function requireIdentity(identity: Identity | null): Identity {
  if (identity === null) {
    throw new ImpdError('PRECONDITION_FAILED', {
      message: 'identity is off on this impd; set IMP_IDENTITY_ISSUER and restart it',
    });
  }

  return identity;
}
