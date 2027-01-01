import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { ImpClient } from '@impz/client';

export interface ResetBaselineOptions {
  readonly client: ImpClient;

  readonly prefixes: readonly string[];

  readonly dataDir: string;
}

export async function resetBaseline(options: Readonly<ResetBaselineOptions>): Promise<void> {
  const client = options.client;

  // impd refuses to remove an imp that a move holds, so the move ends first
  await removeOpenMoves(client, (name) =>
    options.prefixes.some((prefix) => name.startsWith(prefix)),
  );

  const [imps, networks, secrets, oauthClients, tokens, images] = await Promise.all([
    client.imps.list(),
    client.networks.list(),
    client.secrets.list(),
    client.auth.client.list(),
    client.tokens.list(),
    client.images.list(),
  ]);

  const listOwned = (rows: readonly Readonly<{ name: string }>[]) =>
    rows
      .map((row) => row.name)
      .filter((name) => options.prefixes.some((prefix) => name.startsWith(prefix)));

  // Imps go first, since each holds its checkpoints, leases, networks, grants
  // and image.
  for (const name of listOwned(imps)) {
    await client.imps.remove({ name });
  }

  for (const name of listOwned(networks)) {
    await client.networks.remove({ name });
  }

  for (const name of listOwned(secrets)) {
    await client.secrets.remove({ name });
  }

  for (const name of listOwned(oauthClients)) {
    await client.auth.client.remove({ client: name });
  }

  for (const name of listOwned(tokens)) {
    await client.tokens.remove({ name });
  }

  for (const name of listOwned(images)) {
    await client.images.remove({ name });
  }

  await rm(join(options.dataDir, 'broker-test-upstreams.json'), { force: true });
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && 'code' in error && error.code === 'NOT_FOUND'
  );
}

function isMoving(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'MOVING';
}

export async function removeImpIfPresent(client: ImpClient, name: string): Promise<void> {
  try {
    await removeImpUnlessGone(client, name);
  } catch (error) {
    if (!isMoving(error)) {
      throw error;
    }

    // A move runs on in impd after `impz move` stops, and impd refuses to remove an
    // imp a move holds, so the abort ends the move first.
    await removeOpenMoves(client, (moving) => moving === name);
    await removeImpUnlessGone(client, name);
  }
}

async function removeOpenMoves(
  client: ImpClient,
  isOwned: (name: string) => boolean,
): Promise<void> {
  const moves = await client.moves.list();

  for (const move of moves.filter((open) => isOwned(open.imp.name))) {
    await client.moves.abort({ ticket: move.ticket });
  }
}

async function removeImpUnlessGone(client: ImpClient, name: string): Promise<void> {
  try {
    await client.imps.remove({ name });
  } catch (error) {
    if (!isNotFound(error)) {
      throw error;
    }
  }
}

export async function removeTokenIfPresent(client: ImpClient, name: string): Promise<void> {
  try {
    await client.tokens.remove({ name });
  } catch (error) {
    if (!isNotFound(error)) {
      throw error;
    }
  }
}

export async function removeSecretIfPresent(client: ImpClient, name: string): Promise<void> {
  try {
    await client.secrets.remove({ name });
  } catch (error) {
    if (!isNotFound(error)) {
      throw error;
    }
  }
}

export async function removeNetworkIfPresent(client: ImpClient, name: string): Promise<void> {
  try {
    await client.networks.remove({ name });
  } catch (error) {
    if (!isNotFound(error)) {
      throw error;
    }
  }
}

export async function removeOAuthClientIfPresent(client: ImpClient, name: string): Promise<void> {
  try {
    await client.auth.client.remove({ client: name });
  } catch (error) {
    if (!isNotFound(error)) {
      throw error;
    }
  }
}

export async function removeImageIfPresent(client: ImpClient, name: string): Promise<void> {
  try {
    await client.images.remove({ name });
  } catch (error) {
    if (!isNotFound(error)) {
      throw error;
    }
  }
}
