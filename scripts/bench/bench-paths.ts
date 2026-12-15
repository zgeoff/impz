import { resolve } from 'node:path';

const REPOSITORY_ROOT = resolve(import.meta.dir, '..', '..');

export const benchPaths = {
  repositoryRoot: REPOSITORY_ROOT,
  impz: resolve(REPOSITORY_ROOT, 'scripts', 'impz'),
};
