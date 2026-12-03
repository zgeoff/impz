import type { ImpClient } from '@impz/client';
import { readIfPresent } from '../impd/read-if-present';

export async function removeToken(client: ImpClient, id: string): Promise<void> {
  await readIfPresent('tokens.delete', () => client.tokens.delete({ name: id }));
}
