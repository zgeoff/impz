import { expect, test } from 'bun:test';
import { callerContract, findOnlySchema } from '@impz/api';
import * as z from 'zod';

test.each(['build', 'buildStream'] as const)(
  'it refuses for %s a folder whose path is not absolute',
  (name) => {
    const schema = findOnlySchema(callerContract.images[name]['~orpc'].inputSchemas, name);

    const answers = ['--file=/etc/passwd', 'context', '/srv/context'].map(
      (contextDir) =>
        z.instanceof(z.ZodType).parse(schema).safeParse({ contextDir, name: 'web' }).success,
    );

    expect(answers).toStrictEqual([false, false, true]);
  },
);

test('#buildStream takes the ID of an upload, and no name beside it', () => {
  const schema = z
    .instanceof(z.ZodType)
    .parse(
      findOnlySchema(callerContract.images.buildStream['~orpc'].inputSchemas, 'images.buildStream'),
    );

  expect(schema.safeParse({ upload: 'u-1', logs: true }).success).toBeTrue();
  expect(schema.safeParse({ upload: 'u-1', name: 'web' }).success).toBeFalse();
});
