import { expect, test } from 'bun:test';
import * as z from 'zod';
import rig from './rig.config.ts';

test.each(rig.bunfigs.map((bunfig) => bunfig.path).filter((path) => path !== 'bunfig.toml'))(
  'it gives the unit run of %s the same test settings as the root run',
  async (path) => {
    const rootText = await Bun.file(new URL('bunfig.toml', import.meta.url)).text();
    const text = await Bun.file(new URL(path, import.meta.url)).text();

    const root = z.looseObject({ test: z.unknown() }).parse(Bun.TOML.parse(rootText));

    expect(Bun.TOML.parse(text)).toStrictEqual({ test: root.test });
  },
);
