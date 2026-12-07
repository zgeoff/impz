import { expect, test } from 'bun:test';
import { ImpPatternSchema } from './imp-pattern-schema';

test.each(['dev', 'dev-*', '*', '*-test', `a${'b'.repeat(30)}`])(
  '#ImpPatternSchema accepts the pattern %s',
  (pattern) => {
    expect(ImpPatternSchema.safeParse(pattern).data).toBe(pattern);
  },
);

test.each(['', '2dev', '-dev', 'Dev', 'dev_*', 'dev?', `a${'b'.repeat(31)}`])(
  '#ImpPatternSchema rejects the pattern %p',
  (pattern) => {
    const result = ImpPatternSchema.safeParse(pattern);

    expect(result.error?.issues).toPartiallyContain({
      path: [],
      message: 'must be an imp name, with * for any run of characters, such as dev-*',
    });
  },
);
