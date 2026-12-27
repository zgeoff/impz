import { expect, test } from 'bun:test';
import { formatPairedWake } from './format-paired-wake';

test.each([
  {
    name: 'equal builds',
    values: Array.from({ length: 20 }, () => 100),
    expected: '0% (0% to 0%), within 10%',
  },
  {
    name: 'a planted delay',
    values: Array.from({ length: 20 }, () => 110),
    expected: '+10% (+10% to +10%), slower',
  },
  {
    name: 'wide variation',
    values: Array.from({ length: 20 }, (_, index) => 81 + 2 * index),
    expected: '0% (-9% to +9%), within 10%',
  },
  {
    name: 'noise beyond the budget',
    values: Array.from({ length: 20 }, (_, index) => 62 + 4 * index),
    expected: '0% (-18% to +18%), inconclusive',
  },
])('it uses the sixth and fifteenth changes of 20 pairs with $name', (row) => {
  const baseline = new Map(
    Array.from({ length: 20 }, (_, index) => [index + 1, { p50: 100, samples: 61 }]),
  );

  const candidate = new Map(row.values.map((p50, index) => [20 - index, { p50, samples: 61 }]));

  expect(formatPairedWake(baseline, candidate, 20, 61)).toBe(row.expected);
});

test.each([
  {
    rounds: 1,
    samples: 61,
    first: 61,
    second: 61,
    expected: 'inconclusive (need at least 6 pairs)',
  },
  {
    rounds: 5,
    samples: 61,
    first: 61,
    second: 61,
    expected: 'inconclusive (need at least 6 pairs)',
  },
  {
    rounds: 20,
    samples: 1,
    first: 1,
    second: 1,
    expected: 'inconclusive (need at least 2 samples per build per round)',
  },
  {
    rounds: 20,
    samples: 61,
    first: 60,
    second: 60,
    expected: 'inconclusive (round 1 needs 61 samples per build, got 60 and 60)',
  },
  {
    rounds: 20,
    samples: 61,
    first: 61,
    second: 60,
    expected: 'inconclusive (round 1 needs 61 samples per build, got 61 and 60)',
  },
])('it checks $rounds rounds of $first and $second samples against $samples requested', (row) => {
  const baseline = new Map(
    Array.from({ length: 20 }, (_, index) => [index + 1, { p50: 100, samples: row.first }]),
  );

  const candidate = new Map(
    Array.from({ length: 20 }, (_, index) => [index + 1, { p50: 100, samples: row.second }]),
  );

  expect(formatPairedWake(baseline, candidate, row.rounds, row.samples)).toBe(row.expected);
});
