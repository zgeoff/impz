import { existsSync, readFileSync } from 'node:fs';
import { readHostPrivileges } from '@impz/scripts/lib/read-host-privileges';

const args = readHostPrivileges(
  {
    probePath: existsSync,
    readText: (path) => readFileSync(path, 'utf8'),
  },
  process.cwd(),
  {},
);

console.log(args.join('\n'));
