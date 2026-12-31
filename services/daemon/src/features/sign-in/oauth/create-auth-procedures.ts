import type { OAuthClient, OAuthGrant } from '@impz/api';
import { MCPAuthError } from '@zgeoff/mcp-auth';
import type { ClientView, GrantID, GrantView, MCPAuthAdmin } from '@zgeoff/mcp-auth';
import { toTagged } from '@zgeoff/std';
import { match } from 'ts-pattern';
import type { Handlers, HostCall } from '../../../api/types';
import { buildRefused, isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { HostCheck } from '../../../core/write-imp/ask';
import { ImpdError } from '../../../platform/errors/impd-error';
import type { TokenStore } from '../../../services/access/auth/token-store';
import type { ImpdMcpAuth } from './create-impd-mcp-auth';
import { findApproverID } from './find-approver-id';
import { isApproverGone } from './is-approver-gone';
import { pickGrantScope } from './pick-grant-scope';
import { pickOAuthClient } from './pick-oauth-client';

interface AuthProcedureDeps {
  readonly oauth: Pick<ImpdMcpAuth, 'admin' | 'server'>;
  readonly tokens: Pick<TokenStore, 'findById'>;
  readonly transact: (check: HostCheck) => Promise<Refused | null>;
}

type AuthProcedures = Omit<Handlers<'sign-in'>['auth'], 'login' | 'logout'>;

export function createAuthProcedures(deps: Readonly<AuthProcedureDeps>): AuthProcedures {
  const admin = deps.oauth.admin;
  const server = deps.oauth.server;

  // Checks the caller again after the lookups and right before the library's write, which impd's
  // transaction cannot reach into.
  const withManager = async <T>(
    call: HostCall,
    run: () => Promise<T | Refused>,
  ): Promise<T | Refused> => {
    const refused = await deps.transact(call.by);

    return refused ?? run();
  };

  return {
    client: {
      list: (_input, call) =>
        withManager(call, async () => {
          const clients = await admin.clients.list();

          return clients.map((client) => toOAuthClient(client));
        }),
      add: (input, call) =>
        withClientErrors(input.name, () =>
          withManager(call, async () => {
            const added = await admin.clients.add(input.name, input.redirectUris);

            return toOAuthClient(added);
          }),
        ),
      update: (input, call) =>
        withClientErrors(input.client, async () => {
          const target = await resolveClient(admin, input.client);

          if (isRefused(target)) {
            return target;
          }

          return withManager(call, async () => {
            const updated = await admin.clients.update(target.clientID, input.redirectUris);

            return toOAuthClient(updated);
          });
        }),
      remove: (input, call) =>
        withClientErrors(input.client, async () => {
          const target = await resolveClient(admin, input.client);

          if (isRefused(target)) {
            return target;
          }

          return withManager(call, async () => {
            await admin.clients.remove(target.clientID);

            return {};
          });
        }),
    },
    grant: {
      list: (_input, call) =>
        withManager(call, async () => {
          const grants = await admin.grants.list();

          // such a grant lets nobody in, and the hourly pass removes it
          const held = grants.filter((grant) => !isApproverGone(grant, deps.tokens));

          return held.map((grant) => toOAuthGrant(grant, deps.tokens));
        }),
      remove: (input, call) =>
        withManager(call, async () => {
          const isRevoked = await admin.grants.revoke(toTagged<GrantID>(input.id));

          return isRevoked ? {} : buildMissing('oauth-grant', input.id);
        }),
    },
    passkey: {
      list: (_input, call) =>
        withManager(call, async () => {
          const passkeys = await admin.passkeys.list();

          return passkeys.map((passkey) => ({
            id: passkey.id,
            createdAt: new Date(passkey.createdAt),
            lastUsedAt: passkey.lastUsedAt === null ? null : new Date(passkey.lastUsedAt),
          }));
        }),
      enroll: (_input, call) =>
        withManager(call, async () => ({
          token: await admin.passkeys.createEnrollmentToken(),
          url: server === null ? null : `${server.issuer}${server.paths.browser.enroll}`,
        })),
      remove: async (input, call) => {
        const passkeys = await admin.passkeys.list();

        const passkey = passkeys.find((held) => held.id === input.id);

        return withManager(call, async () => {
          // the library removes an unknown passkey without a word
          if (passkey === undefined) {
            return buildMissing('oauth-passkey', input.id);
          }

          await admin.passkeys.remove(passkey.id);

          return {};
        });
      },
      reset: (_input, call) =>
        withManager(call, async () => {
          await admin.passkeys.reset();

          return {};
        }),
    },
  };
}

function toOAuthClient(client: Readonly<ClientView>): OAuthClient {
  return {
    name: client.name,
    clientId: client.clientID,
    redirectUris: client.redirectURIs,
    createdAt: new Date(client.createdAt),
  };
}

async function withClientErrors<T>(
  name: string,
  run: () => Promise<T | Refused>,
): Promise<T | Refused> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof MCPAuthError)) {
      throw error;
    }

    return match(error.code)
      .with('conflict', () => buildConflict(name, `oauth-client ${name} already exists`))
      .with('not-found', () => buildMissing('oauth-client', name))
      .with('invalid-client-name', 'invalid-redirect-uri', () => {
        // Every call may answer BAD_REQUEST, so no procedure declares it and a handler throws it.
        throw new ImpdError('BAD_REQUEST', { message: error.message });
      })
      .with('invalid-setup', () => {
        throw error;
      })
      .exhaustive();
  }
}

function buildConflict(name: string, message: string): Refused {
  return buildRefused('CONFLICT', message, { kind: 'oauth-client', name });
}

function buildMissing(
  kind: 'oauth-client' | 'oauth-grant' | 'oauth-passkey',
  name: string,
): Refused {
  return buildRefused('NOT_FOUND', `${kind} ${name} not found`, { kind, name });
}

async function resolveClient(
  admin: MCPAuthAdmin,
  reference: string,
): Promise<ClientView | Refused> {
  const clients = await admin.clients.list();
  const named = await admin.clients.readByName(reference);

  const picked = pickOAuthClient(reference, clients, named);

  return match(picked)
    .with({ kind: 'found' }, (found) => found.client)
    .with({ kind: 'missing' }, () => buildMissing('oauth-client', reference))
    .with({ kind: 'ambiguous' }, (ambiguous) =>
      buildConflict(
        reference,
        `${String(ambiguous.clientIDs.length)} clients are named ${reference}: ${ambiguous.clientIDs.join(', ')}; name one by its client ID`,
      ),
    )
    .exhaustive();
}

function toOAuthGrant(
  grant: Readonly<GrantView>,
  tokens: Pick<TokenStore, 'findById'>,
): OAuthGrant {
  const tokenID = findApproverID(grant.approvedBy);
  const approver = tokenID === null ? null : tokens.findById(tokenID);

  return {
    id: grant.grantID,
    client: grant.clientName,
    approvedBy: approver === null ? grant.approvedBy : `token:${approver.display}`,
    scope: pickGrantScope(grant.scopes),
    createdAt: new Date(grant.createdAt),
    lastUsedAt: grant.lastUsedAt === null ? null : new Date(grant.lastUsedAt),
  };
}
