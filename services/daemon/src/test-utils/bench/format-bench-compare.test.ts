import { expect, test } from 'bun:test';
import { formatBenchCompare } from './format-bench-compare';

test('it compares each arm with the first, on the lower median of its rounds', () => {
  const table = formatBenchCompare([
    {
      arm: 'baseline',
      json: '{"results":[{"scenario":"wake","concurrency":4,"samples":20,"failures":{},"impdMs":null,"memFileMib":null,"latencyMs":{"p50":200,"p95":400,"p99":600,"max":600}}]}',
    },
    {
      arm: 'candidate',
      json: '{"results":[{"scenario":"wake","concurrency":4,"samples":20,"failures":{"RAM_BUDGET_EXCEEDED":1},"impdMs":null,"memFileMib":null,"latencyMs":{"p50":150,"p95":300,"p99":450,"max":450}}]}',
    },
    {
      arm: 'baseline',
      json: '{"results":[{"scenario":"wake","concurrency":4,"samples":20,"failures":{},"impdMs":null,"memFileMib":null,"latencyMs":{"p50":220,"p95":440,"p99":660,"max":660}}]}',
    },
    {
      arm: 'candidate',
      json: '{"results":[{"scenario":"wake","concurrency":4,"samples":20,"failures":{},"impdMs":null,"memFileMib":null,"latencyMs":{"p50":160,"p95":320,"p99":480,"max":480}}]}',
    },
    {
      arm: 'baseline',
      json: '{"results":[{"scenario":"wake","concurrency":4,"samples":20,"failures":{"RAM_BUDGET_EXCEEDED":2},"impdMs":null,"memFileMib":null,"latencyMs":{"p50":210,"p95":420,"p99":630,"max":630}}]}',
    },
    {
      arm: 'candidate',
      json: '{"results":[{"scenario":"wake","concurrency":4,"samples":20,"failures":{},"impdMs":null,"memFileMib":null,"latencyMs":{"p50":155,"p95":310,"p99":465,"max":465}}]}',
    },
  ]);

  expect(table).toMatchInlineSnapshot(`
    "| scenario | conc | baseline p50 | candidate p50 | baseline p95 | candidate p95 | baseline p99 | candidate p99 | baseline failed | candidate failed |
    | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
    | wake | 4 | 210ms (range 200–220ms) | 155ms (-26.2%) (range 150–160ms) | 420ms | 310ms (-26.2%) | 630ms | 465ms (-26.2%) | 2 | 1 |"
  `);
});

test.each([
  { delayMs: 0, expected: '100ms (0%) (range 98–102ms)' },
  { delayMs: 10, expected: '110ms (+10%) (range 108–112ms)' },
])('it shows a $delayMs ms wake delay beside the noise across rounds', (row) => {
  const reports = [102, 98, 100].flatMap((baselineMs) =>
    [
      { arm: 'baseline', p50: baselineMs },
      { arm: 'candidate', p50: baselineMs + row.delayMs },
    ].map((sample) => ({
      arm: sample.arm,
      json: JSON.stringify({
        results: [
          {
            scenario: 'wake',
            concurrency: 1,
            samples: 31,
            failures: {},
            latencyMs: { p50: sample.p50, p95: 130, p99: 140, max: 140 },
            impdMs: null,
            memFileMib: null,
          },
        ],
      }),
    })),
  );

  expect(formatBenchCompare(reports)).toStrictEqual(
    [
      '| scenario | conc | baseline p50 | candidate p50 | baseline p95 | candidate p95 | baseline p99 | candidate p99 | baseline failed | candidate failed |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      `| wake | 1 | 100ms (range 98–102ms) | ${row.expected} | 130ms | 130ms (0%) | 140ms | 140ms (0%) | 0 | 0 |`,
    ].join('\n'),
  );
});

test('it shows a dash for an arm that took no sample', () => {
  const table = formatBenchCompare([
    {
      arm: 'baseline',
      json: '{"results":[{"scenario":"create","concurrency":64,"samples":20,"failures":{},"impdMs":null,"memFileMib":null,"latencyMs":{"p50":900,"p95":1200,"p99":1500,"max":1500}}]}',
    },
    {
      arm: 'candidate',
      json: '{"results":[{"scenario":"create","concurrency":64,"samples":0,"failures":{},"impdMs":null,"memFileMib":null,"latencyMs":null}]}',
    },
  ]);

  expect(table).toMatchInlineSnapshot(`
    "| scenario | conc | baseline p50 | candidate p50 | baseline p95 | candidate p95 | baseline p99 | candidate p99 | baseline failed | candidate failed |
    | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
    | create | 64 | 900ms | - | 1200ms | - | 1500ms | - | 0 | 0 |"
  `);
});
