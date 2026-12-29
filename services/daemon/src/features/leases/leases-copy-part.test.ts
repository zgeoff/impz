import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { parseCopy } from '../../core/definition/parse-copy';
import released from '../../test-utils/imps/released-copies.json' with { type: 'json' };
import { MOVE_HEADER_ANNOTATION, MoveHeaderSchema } from '../moves/move-header';
import { parseSetHeader } from '../moves/parse-set-header';
import { leasesCopyPart } from './leases-copy-part';

test.each([
  ['twin', 'silent'],
  ['same', 'drop'],
  ['kept', 'silent'],
] as const)('it applies the lease rule to a %s copy', (path, rule) => {
  expect(leasesCopyPart.pick(path, 2)).toStrictEqual({ kind: rule, value: null });
});

test.each([
  ['a one-character label', { label: 'Q', remainingMs: 0 }],
  ['a 64-character label', { label: 'w4.:-_Z1'.repeat(8), remainingMs: 1 }],
  ['a hold with no end', { label: 'hold', remainingMs: null }],
  ['a lease with the longest time left', { label: 'job', remainingMs: 3_153_600_000_000 }],
])('it accepts %s', (_lease, fields) => {
  const [stored] = released.headers;

  invariant(stored);

  const lease = {
    principal: 'tailnet:n1',
    display: 'laptop',
    createdAt: '2026-10-03T00:00:00.000Z',
    ...fields,
  };

  const result = MoveHeaderSchema.safeParse({ ...stored, imp: { ...stored.imp, leases: [lease] } });

  expect(result.data?.imp.leases).toStrictEqual([
    { ...lease, createdAt: new Date('2026-10-03T00:00:00.000Z') },
  ]);
});

test('it rejects a legacy move header with 1025 leases', () => {
  const [stored] = released.headers;

  invariant(stored);

  const leases = Array.from({ length: 1025 }, () => ({
    principal: 'tailnet:n1',
    label: 'job',
    display: 'laptop',
    remainingMs: 60_000,
    createdAt: '2026-10-03T00:00:00.000Z',
  }));

  const result = MoveHeaderSchema.safeParse({ ...stored, imp: { ...stored.imp, leases } });

  expect(result.error?.issues).toPartiallyContain({ path: ['imp', 'leases'], code: 'too_big' });
});

test.each([
  ['a negative time left', { remainingMs: -1 }, 'remainingMs', 'too_small'],
  ['a fractional time left', { remainingMs: 1.5 }, 'remainingMs', 'invalid_type'],
  ['over a century left', { remainingMs: 3_153_600_000_001 }, 'remainingMs', 'too_big'],
  ['an empty label', { label: '' }, 'label', 'invalid_format'],
  ['a non-ASCII label', { label: 'café' }, 'label', 'invalid_format'],
  ['a label with a space', { label: 'a b' }, 'label', 'invalid_format'],
  ['a 65-character label', { label: 'x'.repeat(65) }, 'label', 'invalid_format'],
  ['an empty owner', { principal: '' }, 'principal', 'too_small'],
  ['a 257-character owner', { principal: 'x'.repeat(257) }, 'principal', 'too_big'],
  ['a 257-character display name', { display: 'x'.repeat(257) }, 'display', 'too_big'],
])('it rejects a lease with %s', (_change, fields, field, code) => {
  const [stored] = released.headers;

  invariant(stored);

  const result = MoveHeaderSchema.safeParse({
    ...stored,
    imp: {
      ...stored.imp,
      leases: [
        {
          principal: 'tailnet:n1',
          label: 'job',
          display: 'laptop',
          remainingMs: 60_000,
          createdAt: '2026-10-03T00:00:00.000Z',
          ...fields,
        },
      ],
    },
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['imp', 'leases', 0, field], code });
});

test('it reports the leases named in an older move header without carrying them', () => {
  const [stored] = released.headers;

  invariant(stored);

  const header = parseSetHeader(
    {
      [MOVE_HEADER_ANNOTATION]: JSON.stringify({
        ...stored,
        imp: {
          ...stored.imp,
          leases: [
            {
              principal: 'root',
              label: 'build',
              display: 'root',
              remainingMs: 60_000,
              createdAt: 0,
            },
          ],
        },
      }),
    },
    false,
  );

  invariant('header' in header);

  const copy = parseCopy('same', header);

  invariant(!('kind' in copy));

  expect({ leases: copy.parts.leases, left: copy.left }).toStrictEqual({
    leases: 0,
    left: [{ what: 'leases', why: '1 lease(s) stay on their host.' }],
  });
});
