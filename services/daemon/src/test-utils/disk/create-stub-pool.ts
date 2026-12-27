import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as z from 'zod';
import { buildStubZfs } from '../vm/build-stub-zfs';
import type { Resource } from './types';

const Command = z.array(z.string());

export function createStubPool(resource: Readonly<Resource>, stack: AsyncDisposableStack) {
  const root = resource.root;

  if (resource.kind !== 'stub-zfs' || root === null) {
    return;
  }

  const pool = buildStubZfs({ root, rootDir: resource.dataDir });

  const writeMounts = () => {
    writeFileSync(join(resource.directory, 'mounts'), pool.readMounts());
  };

  writeMounts();

  const server = Bun.serve({
    unix: join(resource.directory, 'pool.sock'),
    fetch: async (request) => {
      const body: unknown = await request.json();
      const result = await pool.run(Command.parse(body));

      writeMounts();

      return Response.json(result);
    },
  });

  stack.defer(() => server.stop(true));
}
