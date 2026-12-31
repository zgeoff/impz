import { ScopeSchema } from '@impz/api';
import type { Scope } from '@impz/api';
import { DEFAULT_PATHS, openMCPAuth, openMCPAuthAdmin } from '@zgeoff/mcp-auth';
import type {
  Access,
  GrantView,
  MCPAuth,
  MCPAuthAdmin,
  MCPAuthAdminOptions,
} from '@zgeoff/mcp-auth';
import type { Principal } from '../../../platform/caller/types';
import type { ImpDatabase, ImpQueries } from '../../../platform/db/open-database';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { Revocations } from '../../../services/access/auth/revocations';
import type { TokenStore } from '../../../services/access/auth/token-store';
import { buildImpGrantLimits } from './build-imp-grant-limits';
import { buildOAuthCaller } from './build-oauth-caller';
import { buildServiceCaller } from './build-service-caller';
import { findApproverID } from './find-approver-id';
import type { ImpLimits } from './imp-limits-schema';
import { isApproverGone } from './is-approver-gone';
import { pickGrantCheck } from './pick-grant-check';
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
}

interface ImpdMcpAuthDeps {
  readonly db: ImpDatabase;
  readonly tokens: Pick<TokenStore, 'findById'>;
  readonly revocations: Pick<Revocations, 'revoke'>;
  readonly config: PublicMcpConfig | null;
  readonly now: () => number;
  readonly hostId: string;
}

export async function createImpdMcpAuth(deps: Readonly<ImpdMcpAuthDeps>): Promise<ImpdMcpAuth> {
  const log = getImpdLogger('oauth');

  const options = {
    database: deps.db,
    scopes: ScopeSchema.options,
    tables: TABLES,
    clock: { now: deps.now },
    onGrantRevoked: (grantID: string) => {
      deps.revocations.revoke(grantID);
      log.info('grant {id} revoked', { id: grantID });
    },
  };

  const config = deps.config;

  // With no public route, impd still keeps the clients, grants and passkeys its CLI manages.
  const serviceFiles = config?.serviceFiles ?? null;
  const service = serviceFiles === null ? null : await readServiceSettings(serviceFiles);

  const opened =
    config === null
      ? { server: null, admin: await openMCPAuthAdmin(options) }
      : await openImpdServer(options, config, deps.tokens, service);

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

      const findCaller = async (queries: Pick<ImpQueries, 'selectFrom'>) => {
        const grant = await queries
          .selectFrom('user')
          .select('approvedBy')
          .where('id', '=', access.grantID)
          .executeTakeFirst();

        const approvedBy = grant?.approvedBy ?? null;

        if (approvedBy === null) {
          return null;
        }

        const tokenID = findApproverID(approvedBy);

        if (tokenID === null) {
          return buildOAuthCaller(access, null, deps.hostId);
        }

        const approver = deps.tokens.findById(tokenID);
        const check = pickGrantCheck({ ...access, approvedBy: `token:${tokenID}` }, approver);

        return approver === null || check.kind === 'revoke'
          ? null
          : buildOAuthCaller(access, approver, deps.hostId);
      };

      const principal = await findCaller(deps.db);

      if (principal === null) {
        return null;
      }

      // The library's own reads wait for impd's open transaction, so this one reads the row in it.
      const readLive = async (queries: Pick<ImpQueries, 'selectFrom'>) => {
        const current = await findCaller(queries);

        return current !== null;
      };

      return { ...principal, ownCredential: { id: access.grantID, readLive } };
    },
  };
}

async function openImpdServer(
  options: Readonly<MCPAuthAdminOptions<Scope>>,
  config: Readonly<PublicMcpConfig>,
  tokens: Pick<TokenStore, 'findById'>,
  service: Readonly<ServiceSettings> | null,
) {
  const server = await openMCPAuth<Scope, ImpLimits>({
    ...options,
    origin: config.origin,
    productName: 'imp',
    paths: DEFAULT_PATHS,
    grantLimits: buildImpGrantLimits({ findToken: tokens.findById }),
    ...(service === null
      ? {}
      : { serviceTokens: { prefix: SERVICE_TOKEN_PREFIX, file: service.tokens } }),
    security: { record: recordSecurityEvent },
  });

  return { server, admin: server };
}
