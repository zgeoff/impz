import { ScopeSchema } from '@impz/api';
import type { Scope } from '@impz/api';
import { DEFAULT_PATHS, openMCPAuth, openMCPAuthAdmin } from '@zgeoff/mcp-auth';
import type {
  Access,
  GrantView,
  MCPAuth,
  MCPAuthAdmin,
  MCPAuthAdminOptions,
  MCPAuthOptions,
  SecurityEvent,
} from '@zgeoff/mcp-auth';
import type { Principal } from '../../../api/types';
import type { Log } from '../../../core/tables/types';
import type { LiveQueries, Reach, Revocations, Tokens } from '../types';
import { buildImpGrantLimits } from './build-imp-grant-limits';
import { buildOAuthCaller } from './build-oauth-caller';
import { buildServiceCaller } from './build-service-caller';
import { findApproverID } from './find-approver-id';
import type { ImpLimits } from './imp-limits-schema';
import { isApproverGone } from './is-approver-gone';
import { pickGrantCheck } from './pick-grant-check';
import type { HeldGrant } from './pick-grant-check';
import type { PublicMcpConfig } from './public-mcp-config';
import { SERVICE_TOKEN_PREFIX, readServiceSettings } from './read-service-settings';
import type { ServiceClients, ServiceSettings } from './read-service-settings';
import { recordSecurityEvent } from './record-security-event';

// The passkey and enrollment tables are new with the shared OAuth server, so impd names them; the
// clients and grants stay in better-auth's tables.
const TABLES = { passkey: 'oauth_passkeys', enrollmentToken: 'oauth_enrollment_tokens' };

export interface ImpdMcpAuth {
  readonly admin: MCPAuthAdmin;

  // null when impd serves no public MCP route
  readonly server: MCPAuth<Scope, ImpLimits> | null;
  readonly readCaller: (access: Access<Scope, ImpLimits>) => Promise<Principal | null>;

  // ends each grant that the imp token approved, before the owner's passkey approved each one
  readonly removeTokenGrants: (tokenID: string) => Promise<void>;

  // The library's expired rows, and each grant that outlived the token that approved it: impd died
  // between the two removals.
  readonly removeExpired: () => Promise<void>;
  readonly recordEvent: (event: SecurityEvent) => void;
}

interface ImpdMcpAuthDeps {
  // where the library keeps its clients, grants and passkeys
  readonly database: MCPAuthAdminOptions<Scope>['database'];

  // who approved the grant, read in `live` when a write has a transaction open; null for a grant
  // that is gone
  readonly readApprover: (grantID: string, live: LiveQueries | null) => Promise<string | null>;
  readonly tokens: Pick<Tokens, 'findById'>;
  readonly toReach: (approver: Principal) => Reach;
  readonly revocations: Pick<Revocations, 'revoke'>;
  readonly config: PublicMcpConfig | null;
  readonly now: () => number;
  readonly hostId: string;
  readonly log: Log;
}

export async function createImpdMcpAuth(deps: Readonly<ImpdMcpAuthDeps>): Promise<ImpdMcpAuth> {
  const recordEvent = (event: SecurityEvent) => {
    recordSecurityEvent(deps.log, event);
  };

  const options = {
    database: deps.database,
    scopes: ScopeSchema.options,
    tables: TABLES,
    clock: { now: deps.now },
    onGrantRevoked: (grantID: string) => {
      deps.revocations.revoke(grantID);
      deps.log.info('grant {id} revoked', { id: grantID });
    },
  };

  const resolveGrant = (grant: HeldGrant) => {
    const tokenID = findApproverID(grant.approvedBy);
    const approver = tokenID === null ? null : deps.tokens.findById(tokenID);
    const covers = approver === null ? null : deps.toReach(approver);

    return { approver, check: pickGrantCheck(grant, covers) };
  };

  const config = deps.config;

  // With no public route, impd still keeps the clients, grants and passkeys its CLI manages.
  const serviceFiles = config?.serviceFiles ?? null;

  const service =
    config === null || serviceFiles === null
      ? null
      : await readServiceSettings(serviceFiles, `${config.origin}${DEFAULT_PATHS.machine.mcp}`);

  const opened =
    config === null
      ? { server: null, admin: await openMCPAuthAdmin(options) }
      : await openImpdServer(options, config, service, {
          grantLimits: buildImpGrantLimits((grant) => resolveGrant(grant).check),
          security: { record: recordEvent },
        });

  const serviceClients: ServiceClients = service?.clients ?? {};
  const server = opened.server;
  const admin = opened.admin;

  const removeGrants = async (isEnded: (grant: GrantView) => boolean) => {
    const grants = await admin.grants.list();

    for (const grant of grants) {
      if (isEnded(grant)) {
        await admin.grants.revoke(grant.grantID);
      }
    }
  };

  return {
    admin,
    server,
    recordEvent,
    removeTokenGrants: (tokenID) =>
      removeGrants((grant) => findApproverID(grant.approvedBy) === tokenID),
    removeExpired: async () => {
      await admin.removeExpired();

      await removeGrants((grant) => isApproverGone(grant, deps.tokens));
    },
    readCaller: async (access) => {
      if (access.kind === 'service') {
        return buildServiceCaller(access, serviceClients, deps.hostId);
      }

      const findCaller = async (live: LiveQueries | null) => {
        const approvedBy = await deps.readApprover(access.grantID, live);

        if (approvedBy === null) {
          return null;
        }

        const grant = resolveGrant({ ...access, approvedBy });

        return grant.check.kind === 'revoke'
          ? null
          : buildOAuthCaller(access, grant.approver, deps.hostId);
      };

      const principal = await findCaller(null);

      if (principal === null) {
        return null;
      }

      // The library's own reads wait for impd's open transaction, so this one reads the row in it.
      const readLive = async (live: LiveQueries) => {
        const current = await findCaller(live);

        return current !== null;
      };

      return { ...principal, ownCredential: { id: access.grantID, readLive } };
    },
  };
}

async function openImpdServer(
  options: Readonly<MCPAuthAdminOptions<Scope>>,
  config: Readonly<PublicMcpConfig>,
  service: Readonly<ServiceSettings> | null,
  rules: Readonly<Pick<MCPAuthOptions<Scope, ImpLimits>, 'grantLimits' | 'security'>>,
) {
  const server = await openMCPAuth<Scope, ImpLimits>({
    ...options,
    ...rules,
    origin: config.origin,
    productName: 'imp',
    paths: DEFAULT_PATHS,
    ...(service === null
      ? {}
      : { serviceTokens: { prefix: SERVICE_TOKEN_PREFIX, file: service.tokens } }),
  });

  return { server, admin: server };
}
