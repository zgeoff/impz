import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { ImpClient } from '@impz/client';
import { waitForChangeEnd } from '@impz/client/internal';
import { pickOwnedTickets } from './pick-owned-tickets';

// the calls that end the moves of an imp
type MoveEndingCalls = Pick<ImpClient['moves'], 'list' | 'abort' | 'status'>;

// the calls that end the moves of an imp and remove it
interface ImpRemovalClient {
  readonly imps: Pick<ImpClient['imps'], 'remove'>;
  readonly moves: MoveEndingCalls;
  readonly operations: Pick<ImpClient['operations'], 'wait'>;
}

export interface ResetBaselineOptions {
  readonly client: Pick<ImpClient, 'imps' | 'networks' | 'secrets' | 'auth' | 'tokens' | 'images'> &
    Pick<ImpRemovalClient, 'moves' | 'operations'>;

  readonly prefixes: readonly string[];

  readonly dataDir: string;
}

export async function resetBaseline(options: Readonly<ResetBaselineOptions>): Promise<void> {
  const client = options.client;

  // impd refuses to remove an imp that a move holds, so the move ends first
  await endOpenMoves(client, (name) => options.prefixes.some((prefix) => name.startsWith(prefix)));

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
    await removeImpIfPresent(client, name);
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

export async function removeImpIfPresent(
  client: Readonly<ImpRemovalClient>,
  name: string,
): Promise<void> {
  const isOwned = (moving: string) => moving === name;

  // A move runs on in impd after `impz move` stops, and impd refuses to remove an imp a move
  // holds. A target that still fetches has no imp yet and makes it later, so the move ends first
  // even when the imp isn't there.
  await endOpenMoves(client, isOwned);

  try {
    await removeImpUnlessGone(client, name);
  } catch (error) {
    if (!isMoving(error)) {
      throw error;
    }

    // a send that was still on its way when the moves were listed holds the imp now
    await endOpenMoves(client, isOwned);
    await removeImpUnlessGone(client, name);
  }
}

// A target drops a given-up imp in a later step of its own, and a target that already asks its
// source refuses the abort and ends the move once the source answers, so the removal that follows
// waits for every move to end, not only for the abort.
async function endOpenMoves(
  client: Readonly<{ moves: MoveEndingCalls }>,
  isOwned: (name: string) => boolean,
): Promise<void> {
  const moves = await client.moves.list();

  const owned = pickOwnedTickets(moves, isOwned);

  if (owned.length === 0) {
    return;
  }

  for (const ticket of owned) {
    await abortUnlessAsking(client, ticket);
  }

  for (const ticket of owned) {
    await waitForMoveEnd(client, ticket);
  }
}

async function abortUnlessAsking(
  client: Readonly<{ moves: MoveEndingCalls }>,
  ticket: string,
): Promise<void> {
  try {
    await client.moves.abort({ ticket });
  } catch (error) {
    if (!isConflict(error)) {
      throw error;
    }
  }
}

function isConflict(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && 'code' in error && error.code === 'CONFLICT'
  );
}

const MOVE_END_WAIT_S = 10;
const MOVE_END_ROUNDS = 6;

// impd answers a status wait when the move's phase changes, so the wait follows each phase to the
// end, up to a minute in all
async function waitForMoveEnd(
  client: Readonly<{ moves: MoveEndingCalls }>,
  ticket: string,
): Promise<void> {
  let shown = await client.moves.status({ ticket });

  for (let round = 0; shown.isOpen && round < MOVE_END_ROUNDS; round += 1) {
    shown = await client.moves.status({ ticket, waitSeconds: MOVE_END_WAIT_S });
  }

  if (shown.isOpen) {
    throw new Error(`the move ${ticket} is still ${shown.phase}; end it to remove its imp`);
  }
}

async function removeImpUnlessGone(
  client: Readonly<Pick<ImpRemovalClient, 'imps' | 'operations'>>,
  name: string,
): Promise<void> {
  try {
    const removed = await client.imps.remove({ name, waitSeconds: 25 });

    await waitForChangeEnd(client, removed);
  } catch (error) {
    if (!isNotFound(error)) {
      throw error;
    }
  }
}

function isMoving(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === 'MOVING' || error.code === 'ARRIVING')
  );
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
