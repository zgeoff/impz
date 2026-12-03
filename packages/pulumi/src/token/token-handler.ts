import type { ResourceHandler } from '../types';
import { checkToken } from './check-token';
import { createToken } from './create-token';
import { diffToken } from './diff-token';
import { readToken } from './read-token';
import { removeToken } from './remove-token';
import { updateToken } from './update-token';

export const tokenHandler: ResourceHandler = {
  check: checkToken,
  diff: diffToken,
  create: createToken,
  read: readToken,
  update: updateToken,
  remove: (client, id) => removeToken(client, id),
};
