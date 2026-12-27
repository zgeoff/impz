import { expect, mock, test } from 'bun:test';
import { buildStubAnswerQueue } from '@impz/shared/test-utils/build-stub-answer-queue';
import { runBenchComparison } from './run-bench-comparison';

test('it saves the report of an arm that failed, and fails the comparison', async () => {
  const writeReport = mock<(path: string, json: string) => void>(() => {});

  const code = await runBenchComparison(
    {
      runArm: () => Promise.resolve({ json: '{"results":[]}\n', isPassed: false }),
      makeDirectory: () => {},
      writeReport,
      appendSummary: null,
      print: () => {},
      printError: () => {},
    },
    {
      arms: [{ name: 'candidate', checkout: '.' }],
      rounds: 1,
      out: '/work/out',
      benchArgs: ['wake'],
      warmUpArgs: ['bench', 'create'],
    },
  );

  expect(writeReport).toHaveBeenCalledExactlyOnceWith(
    '/work/out/candidate-1.json',
    '{"results":[]}\n',
  );

  expect(code).toBe(1);
});

test('it runs the arms after one that stopped, writes the table, and fails the comparison', async () => {
  const runs = buildStubAnswerQueue([
    () => Promise.reject(new Error('bench arms: imp-dev already runs')),
    () => Promise.resolve({ json: '{"results":[]}\n', isPassed: true }),
  ]);

  const runArm = mock(() => runs.next()());
  const appendSummary = mock<(text: string) => void>(() => {});
  const printError = mock<(text: string) => void>(() => {});

  const code = await runBenchComparison(
    {
      runArm,
      makeDirectory: () => {},
      writeReport: () => {},
      appendSummary,
      print: () => {},
      printError,
    },
    {
      arms: [
        { name: 'baseline', checkout: '/work/baseline' },
        { name: 'candidate', checkout: '.' },
      ],
      rounds: 1,
      out: '/work/out',
      benchArgs: ['wake'],
      warmUpArgs: ['bench', 'create'],
    },
  );

  expect(code).toBe(1);
  expect(runArm).toHaveBeenCalledTimes(2);
  expect(appendSummary).toHaveBeenCalledOnce();

  expect(printError).toHaveBeenCalledWith(
    'bench arms: baseline-1 stopped: bench arms: imp-dev already runs',
  );
});

test('it leaves a report that does not parse out of the table, and fails the comparison', async () => {
  const runs = buildStubAnswerQueue([
    { json: 'impd: listen EADDRINUSE\n', isPassed: true },
    {
      json: '{"results":[{"scenario":"wake","concurrency":1,"samples":3,"failures":{},"impdMs":null,"memFileMib":null,"latencyMs":{"p50":200,"p95":210,"p99":220,"max":220}}]}\n',
      isPassed: true,
    },
  ]);

  const print = mock<(text: string) => void>(() => {});
  const printError = mock<(text: string) => void>(() => {});

  const code = await runBenchComparison(
    {
      runArm: () => Promise.resolve(runs.next()),
      makeDirectory: () => {},
      writeReport: () => {},
      appendSummary: null,
      print,
      printError,
    },
    {
      arms: [
        { name: 'baseline', checkout: '/work/baseline' },
        { name: 'candidate', checkout: '.' },
      ],
      rounds: 1,
      out: '/work/out',
      benchArgs: ['wake'],
      warmUpArgs: ['bench', 'create'],
    },
  );

  expect(code).toBe(1);

  expect(print).toHaveBeenCalledExactlyOnceWith(
    '| scenario | conc | candidate p50 | candidate p95 | candidate p99 | candidate failed |\n| --- | --- | --- | --- | --- | --- |\n| wake | 1 | 200ms | 210ms | 220ms | 0 |',
  );

  expect(printError).toHaveBeenCalledWith(
    'bench arms: baseline-1 printed a report that does not parse',
  );
});

test('it passes a comparison whose every arm passed, and adds the table to the summary', async () => {
  const appendSummary = mock<(text: string) => void>(() => {});

  const code = await runBenchComparison(
    {
      runArm: () => Promise.resolve({ json: '{"results":[]}\n', isPassed: true }),
      makeDirectory: () => {},
      writeReport: () => {},
      appendSummary,
      print: () => {},
      printError: () => {},
    },
    {
      arms: [
        { name: 'baseline', checkout: '/work/baseline' },
        { name: 'candidate', checkout: '.' },
      ],
      rounds: 1,
      out: '/work/out',
      benchArgs: ['wake'],
      warmUpArgs: ['bench', 'create'],
    },
  );

  expect(code).toBe(0);
  expect(appendSummary).toHaveBeenCalledOnce();
});

function setupTest() {
  const wakeHeader = [
    '| scenario | conc | control p50 | trial p50 | control p95 | trial p95 | control p99 | trial p99 | control failed | trial failed | paired wake p50 change (95% interval if pairs are independent) |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];

  const wakePlan = {
    arms: [
      { name: 'control', checkout: './control' },
      { name: 'trial', checkout: '.' },
    ],
    rounds: 6,
    out: '/work/out',
    benchArgs: ['wake', '--concurrency', '1', '--samples', '61'],
    pairedWake: { levels: [1], samples: 61 },
    warmUpArgs: ['bench', 'create'],
  };

  return { wakeHeader, wakePlan };
}

test.each([
  { name: 'a measured delay', isPassed: true, expected: '+10% (+10% to +10%), slower', code: 0 },
  {
    name: 'a failed candidate',
    isPassed: false,
    expected: 'inconclusive (invalid pair in round 1)',
    code: 1,
  },
])('it keeps build identities when reversing even wake rounds with $name', async (row) => {
  const order: string[] = [];
  const fixture = setupTest();
  const tables: string[] = [];

  const values = new Map([
    ['control', 100],
    ['trial', 110],
  ]);

  const code = await runBenchComparison(
    {
      runArm: (plan) => {
        const arm = plan.arm.name;

        order.push(arm);

        const json = JSON.stringify({
          results: [
            {
              scenario: 'wake',
              concurrency: 1,
              samples: 61,
              failures: {},
              latencyMs: { p50: values.get(arm), p95: 250, p99: 260, max: 270 },
              impdMs: null,
              memFileMib: null,
            },
          ],
        });

        return Promise.resolve({ json, isPassed: arm === 'control' || row.isPassed });
      },
      makeDirectory: () => {},
      writeReport: () => {},
      appendSummary: null,
      print: (table) => {
        tables.push(table);
      },
      printError: () => {},
    },
    fixture.wakePlan,
  );

  expect({ code, order, tables }).toStrictEqual({
    code: row.code,
    order: Array.from({ length: 3 }, () => ['control', 'trial', 'trial', 'control']).flat(),
    tables: [
      [
        ...fixture.wakeHeader,
        `| wake | 1 | 100ms (range 100–100ms) | 110ms (range 110–110ms) | 250ms | 250ms | 260ms | 260ms | 0 | 0 | ${row.expected} |`,
      ].join('\n'),
    ],
  });
});

test.each([null, '{"results":[]}', 'unreadable'])(
  'it shows the requested wake row when every report is %s',
  async (json) => {
    const fixture = setupTest();
    const tables: string[] = [];

    const code = await runBenchComparison(
      {
        runArm: () => Promise.resolve({ json, isPassed: true }),
        makeDirectory: () => {},
        writeReport: () => {},
        appendSummary: null,
        print: (table) => {
          tables.push(table);
        },
        printError: () => {},
      },
      fixture.wakePlan,
    );

    expect({ code, tables }).toStrictEqual({
      code: 1,
      tables: [
        [
          ...fixture.wakeHeader,
          '| wake | 1 | - | - | - | - | - | - | 0 | 0 | inconclusive (invalid pair in round 1) |',
        ].join('\n'),
      ],
    });
  },
);
