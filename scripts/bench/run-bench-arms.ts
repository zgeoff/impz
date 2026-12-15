// docs/runbooks/development.md#the-bench-job runs this comparison.
import { appendFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { parseBenchArmsArgs } from '@impz/daemon/test-utils/bench/parse-bench-arms-args';
import { runBenchArm } from '@impz/daemon/test-utils/bench/run-bench-arm';
import type { BenchArmDeps } from '@impz/daemon/test-utils/bench/run-bench-arm';
import { runBenchComparison } from '@impz/daemon/test-utils/bench/run-bench-comparison';
import { runCommand } from '@impz/e2e-harness/instance';
import { systemClock } from '@zgeoff/std';
import { withDevLock } from '../lib/with-dev-lock';
import { writeStderr } from '../lib/write-stderr';
import { writeStdoutLine } from '../lib/write-stdout-line';
import { writeText } from '../lib/write-text';

const IMPZ = resolve(import.meta.dir, '..', '..', '..', 'scripts', 'impz');

const ARM_DEPS: BenchArmDeps = {
  withDevLock: (name, run) => withDevLock(tmpdir(), name, run),
  runCommand: (argv, env) => runCommand(argv, { env }),
  writeLog: writeText,
  now: systemClock.now,
  sleep: systemClock.sleep,
  onStderr: writeStderr,
};

const args = parseBenchArmsArgs(process.argv.slice(2));

if (typeof args === 'string') {
  writeStderr(`${args}\n`);

  process.exit(2);
}

const summary = process.env['GITHUB_STEP_SUMMARY'];

const code = await runBenchComparison(
  {
    runArm: (plan) =>
      runBenchArm(ARM_DEPS, { ...plan, impz: IMPZ, env: process.env, cwd: process.cwd() }),
    makeDirectory: (path) => {
      mkdirSync(path, { recursive: true });
    },
    writeReport: writeText,
    appendSummary:
      summary === undefined
        ? null
        : (text) => {
            appendFileSync(summary, text);
          },
    print: writeStdoutLine,
    printError: (text) => {
      writeStderr(`${text}\n`);
    },
  },
  args,
);

process.exit(code);
