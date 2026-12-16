import { readIfPresent } from '../impd/read-if-present';
import type { ResourceHandler } from '../types';
import { checkSecret } from './check-secret';
import { createSecret } from './create-secret';
import { diffSecret } from './diff-secret';
import { readSecret } from './read-secret';
import { updateSecret } from './update-secret';

export const secretHandler: ResourceHandler = {
  check: checkSecret,
  diff: diffSecret,
  create: createSecret,
  read: readSecret,
  update: updateSecret,
  remove: async (client, id) => {
    await readIfPresent('secrets.delete', () => client.secrets.delete({ name: id }));
  },
};
