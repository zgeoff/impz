import { RedirectUriSchema } from '@impz/api';
import { defineCommand, defineGroup } from '../cli/define-command';
import { runAction } from '../cli/run-action';
import { UsageError } from '../cli/usage-error';
import {
  formatOAuthClients,
  formatOAuthEnrollment,
  formatOAuthGrants,
  formatOAuthPasskeys,
} from '../output/format-table';

const clientArg = { type: 'positional', description: 'client name', required: true } as const;

const clientReferenceArg = {
  type: 'positional',
  description: 'client ID, or a name that only one client holds (impz auth client list)',
  required: true,
} as const;

const redirectArg = {
  type: 'string',
  multiple: true,
  description: 'a redirect URI of the client, matched exactly; give it once per URI',
  required: true,
} as const;

const clientAddCommand = defineCommand({
  name: 'add',
  description: "Add a client; its client ID prints on stdout, for the connector's settings",
  args: { name: clientArg, 'redirect-uri': redirectArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const redirectUris = parseRedirectUris(ctx.values['redirect-uri']);

      const added = await client.oauth.clients.add({ name: ctx.values.name, redirectUris });

      ctx.extensions.impz.print(added, (made) => made.clientId);
    }),
});

const clientUpdateCommand = defineCommand({
  name: 'update',
  description: "Replace a client's redirect URIs; its client ID and grants stay",
  args: { client: clientReferenceArg, 'redirect-uri': redirectArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const redirectUris = parseRedirectUris(ctx.values['redirect-uri']);

      const updated = await client.oauth.clients.update({
        client: ctx.values.client,
        redirectUris,
      });

      ctx.extensions.impz.print(updated, (shown) => formatOAuthClients([shown]));
    }),
});

const clientListCommand = defineCommand({
  name: 'list',
  description: 'List clients, their client IDs and redirect URIs',
  args: {},
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const clients = await client.oauth.clients.list();

      ctx.extensions.impz.print(clients, formatOAuthClients);
    }),
});

const clientRemoveCommand = defineCommand({
  name: 'remove',
  description: 'Remove a client; its grants end, and their sessions and commands with them',
  args: { client: clientReferenceArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      await client.oauth.clients.delete({ client: ctx.values.client });

      ctx.extensions.impz.print({}, null);
    }),
});

const clientCommand = defineGroup({
  name: 'client',
  description: 'Add, list, change or remove the clients that may sign in',
  subCommands: {
    add: clientAddCommand,
    update: clientUpdateCommand,
    list: clientListCommand,
    remove: clientRemoveCommand,
  },
});

const grantListCommand = defineCommand({
  name: 'list',
  description: 'List grants: their client, what approved them, and their scope',
  args: {},
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const grants = await client.oauth.grants.list();

      ctx.extensions.impz.print(grants, formatOAuthGrants);
    }),
});

const grantRemoveCommand = defineCommand({
  name: 'remove',
  description: 'End a grant; its tokens, sessions and running commands end at once',
  args: {
    id: { type: 'positional', description: 'grant ID (impz auth grant list)', required: true },
  },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      await client.oauth.grants.delete({ id: ctx.values.id });

      ctx.extensions.impz.print({}, null);
    }),
});

const grantCommand = defineGroup({
  name: 'grant',
  description: 'List or end the grants sign-ins made',
  subCommands: { list: grantListCommand, remove: grantRemoveCommand },
});

const passkeyEnrollCommand = defineCommand({
  name: 'enroll',
  description:
    'Make a one-time enrollment token; open the page it names and enter the token to enroll a passkey',
  args: {},
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const enrollment = await client.oauth.passkeys.enroll();

      ctx.extensions.impz.print(enrollment, formatOAuthEnrollment);
    }),
});

const passkeyListCommand = defineCommand({
  name: 'list',
  description: "List the owner's passkeys, which approve each sign-in",
  args: {},
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const passkeys = await client.oauth.passkeys.list();

      ctx.extensions.impz.print(passkeys, formatOAuthPasskeys);
    }),
});

const passkeyRemoveCommand = defineCommand({
  name: 'remove',
  description: 'Remove a passkey; it signs in no more',
  args: {
    id: { type: 'positional', description: 'passkey ID (impz auth passkey list)', required: true },
  },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      await client.oauth.passkeys.delete({ id: ctx.values.id });

      ctx.extensions.impz.print({}, null);
    }),
});

const passkeyResetCommand = defineCommand({
  name: 'reset',
  description: 'Remove every passkey, and end each sign-in in progress; grants stay',
  args: {},
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      await client.oauth.passkeys.reset();

      ctx.extensions.impz.print({}, null);
    }),
});

const passkeyCommand = defineGroup({
  name: 'passkey',
  description: "Enroll, list or remove the owner's passkeys, which approve each sign-in",
  subCommands: {
    enroll: passkeyEnrollCommand,
    list: passkeyListCommand,
    remove: passkeyRemoveCommand,
    reset: passkeyResetCommand,
  },
});

export const authCommand = defineGroup({
  name: 'auth',
  description: 'Manage sign-ins to the public MCP route: clients, grants and passkeys',
  subCommands: { client: clientCommand, grant: grantCommand, passkey: passkeyCommand },
});

function parseRedirectUris(texts: readonly string[]): string[] {
  const uris = texts.map((uri) => uri.trim());
  const bad = uris.find((uri) => !RedirectUriSchema.safeParse(uri).success);

  if (bad !== undefined) {
    throw new UsageError(
      `--redirect-uri takes https URLs, or http on a loopback host, with no fragment; not ${bad}`,
    );
  }

  return uris;
}
