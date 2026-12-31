import type { OAuthClient, OAuthGrant } from '@impz/api';
import { MCPAuthError } from '@zgeoff/mcp-auth';
import type { ClientView, GrantID, GrantView, MCPAuthAdmin } from '@zgeoff/mcp-auth';
import { toTagged } from '@zgeoff/std';
import { match } from 'ts-pattern';
import { pickGrantScope } from '../features/sign-in/oauth/pick-grant-scope';
import { pickOAuthClient } from '../features/sign-in/oauth/pick-oauth-client';
import { buildConflictError, buildNotFoundError } from '../platform/errors/build-not-found-error';
import { ImpdError } from '../platform/errors/impd-error';
import type { TokenStore } from '../services/access/auth/token-store';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';

export function createAuthRoutes(os: RpcImplementer, deps: RouterDeps) {
  const admin = deps.oauth.admin;
  const server = deps.oauth.server;

  return {
    client: {
      list: os.auth.client.list.handler(async (context) => {
        await context.context.requireLive();

        const clients = await admin.clients.list();

        return clients.map((client) => toOAuthClient(client));
      }),
      add: os.auth.client.add.handler((context) =>
        withClientErrors(context.input.name, async () => {
          await context.context.requireLive();

          const added = await admin.clients.add(context.input.name, context.input.redirectUris);

          return toOAuthClient(added);
        }),
      ),
      update: os.auth.client.update.handler((context) =>
        withClientErrors(context.input.client, async () => {
          const target = await resolveClient(admin, context.input.client);

          // after the lookups and right before the library's write, which impd cannot reach into
          await context.context.requireLive();

          const updated = await admin.clients.update(target.clientID, context.input.redirectUris);

          return toOAuthClient(updated);
        }),
      ),
      remove: os.auth.client.remove.handler((context) =>
        withClientErrors(context.input.client, async () => {
          const target = await resolveClient(admin, context.input.client);

          // after the lookups and right before the library's write, which impd cannot reach into
          await context.context.requireLive();
          await admin.clients.remove(target.clientID);

          return {};
        }),
      ),
    },
    grant: {
      list: os.auth.grant.list.handler(async (context) => {
        await context.context.requireLive();

        const grants = await admin.grants.list();

        return grants.map((grant) => toOAuthGrant(grant, deps.tokens));
      }),
      remove: os.auth.grant.remove.handler(async (context) => {
        await context.context.requireLive();

        const isRevoked = await admin.grants.revoke(toTagged<GrantID>(context.input.id));

        if (!isRevoked) {
          throw buildNotFoundError('oauth-grant', context.input.id);
        }

        return {};
      }),
    },
    passkey: {
      list: os.auth.passkey.list.handler(async (context) => {
        await context.context.requireLive();

        const passkeys = await admin.passkeys.list();

        return passkeys.map((passkey) => ({
          id: passkey.id,
          createdAt: new Date(passkey.createdAt),
          lastUsedAt: passkey.lastUsedAt === null ? null : new Date(passkey.lastUsedAt),
        }));
      }),
      enroll: os.auth.passkey.enroll.handler(async (context) => {
        await context.context.requireLive();

        return {
          token: await admin.passkeys.createEnrollmentToken(),
          url: server === null ? null : `${server.issuer}${server.paths.browser.enroll}`,
        };
      }),
      remove: os.auth.passkey.remove.handler(async (context) => {
        await context.context.requireLive();

        const passkeys = await admin.passkeys.list();

        const passkey = passkeys.find((held) => held.id === context.input.id);

        // the library removes an unknown passkey without a word
        if (passkey === undefined) {
          throw buildNotFoundError('oauth-passkey', context.input.id);
        }

        // after the lookup and right before the library's write, which impd cannot reach into
        await context.context.requireLive();
        await admin.passkeys.remove(passkey.id);

        return {};
      }),
      reset: os.auth.passkey.reset.handler(async (context) => {
        await context.context.requireLive();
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

async function withClientErrors<T>(name: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof MCPAuthError)) {
      throw error;
    }

    throw match(error.code)
      .with('conflict', () => buildConflictError('oauth-client', name))
      .with('not-found', () => buildNotFoundError('oauth-client', name))
      .with(
        'invalid-client-name',
        'invalid-redirect-uri',
        () => new ImpdError('BAD_REQUEST', { message: error.message }),
      )
      .with('invalid-setup', () => error)
      .exhaustive();
  }
}

async function resolveClient(admin: MCPAuthAdmin, reference: string): Promise<ClientView> {
  const clients = await admin.clients.list();
  const named = await admin.clients.readByName(reference);

  const picked = pickOAuthClient(reference, clients, named);

  return match(picked)
    .with({ kind: 'found' }, (found) => found.client)
    .with({ kind: 'missing' }, () => {
      throw buildNotFoundError('oauth-client', reference);
    })
    .with({ kind: 'ambiguous' }, (ambiguous) => {
      throw buildConflictError(
        'oauth-client',
        reference,
        `${String(ambiguous.clientIDs.length)} clients are named ${reference}: ${ambiguous.clientIDs.join(', ')}; name one by its client ID`,
      );
    })
    .exhaustive();
}

function toOAuthGrant(
  grant: Readonly<GrantView>,
  tokens: Pick<TokenStore, 'findById'>,
): OAuthGrant {
  const approvedBy = grant.approvedBy.startsWith('token:')
    ? `token:${formatApprover(grant.approvedBy.slice('token:'.length), tokens)}`
    : grant.approvedBy;

  return {
    id: grant.grantID,
    client: grant.clientName,
    approvedBy,
    scope: pickGrantScope(grant.scopes),
    createdAt: new Date(grant.createdAt),
    lastUsedAt: grant.lastUsedAt === null ? null : new Date(grant.lastUsedAt),
  };
}

// a removed token's ID stays, since its name went with it
function formatApprover(tokenID: string, tokens: Pick<TokenStore, 'findById'>): string {
  return tokens.findById(tokenID)?.display ?? tokenID;
}
