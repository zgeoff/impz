import { expect, test } from 'bun:test';
import * as z from 'zod';

test('it gives the isolated unit run the same test settings as the root run', async () => {
  const rootText = await Bun.file(new URL('bunfig.toml', import.meta.url)).text();
  const isolatedText = await Bun.file(new URL('bunfig.isolated.toml', import.meta.url)).text();

  const root = z.looseObject({ test: z.unknown() }).parse(Bun.TOML.parse(rootText));

  expect(Bun.TOML.parse(isolatedText)).toStrictEqual({ test: root.test });
});
