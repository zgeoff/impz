import type { ImpClient } from '@impz/client';
import { readIfPresent } from '../impd/read-if-present';
import type { ResourceHandler } from '../types';
import { addGrant } from './add-grant';
import { checkGrant } from './check-grant';
import { diffGrant } from './diff-grant';
import { parseGrantID } from './parse-grant-id';
import { readGrant } from './read-grant';

export const grantHandler: ResourceHandler = {
  check: checkGrant,
  diff: diffGrant,
  create: addGrant,
  read: readGrant,
  update: async (client, change) => {
    const added = await addGrant(client, change.news, change.isPreview);

    return { outs: added.outs };
  },
  remove: removeGrant,
};

async function removeGrant(client: ImpClient, id: string): Promise<void> {
  const parsedID = parseGrantID(id);

  if (parsedID === null) {
    throw new Error(`a grant's ID is <imp>/<secret name>, and ${id} is not`);
  }

  await readIfPresent('grants.delete', () =>
    client.grants.delete({ name: parsedID.imp, secret: parsedID.secret }),
  );
}
