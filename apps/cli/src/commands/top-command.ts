import { watchEvents } from '@impz/client';
import type { Imp } from '@impz/client';
import { formatBytes, formatDuration } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import { defineCommand } from '../cli/define-command';
import { runAction } from '../cli/run-action';
import { toSignalExitCode } from '../cli/to-signal-exit-code';
import { formatCpuUse } from '../output/format-cpu-use';
import { formatDiskUse } from '../output/format-disk-use';
import { formatTable } from '../output/format-table';

const TOP_REFRESH_MS = 2000;
const TOP_EVENT_DEBOUNCE_MS = 200;
const HIDE_CURSOR = '\u001B[?25l';
const SHOW_CURSOR = '\u001B[?25h';
const ENDING_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/* @internal */
export function formatTop(imps: readonly Imp[]): string {
  const sorted = imps.toSorted(
    (left, right) =>
      (right.resources?.sample?.cpuPercent ?? -1) - (left.resources?.sample?.cpuPercent ?? -1) ||
      left.name.localeCompare(right.name),
  );

  return formatTable(
    [
      'NAME',
      'STATE',
      'CPU',
      'WEIGHT',
      'THROTTLED',
      'RAM',
      'DISK',
      'NET IN',
      'NET OUT',
      'WAKES',
      'AWAKE',
    ],
    sorted.map((imp) => {
      const sample = imp.resources?.sample;

      return [
        imp.name,
        imp.state,
        formatCpuUse(imp),
        String(imp.cpu?.weight ?? '-'),
        sample === undefined ? '-' : formatDuration(sample.cpuThrottledMs),
        imp.ramMib === undefined ? '-' : `${String(imp.ramMib)} MiB`,
        formatDiskUse(imp),
        sample === undefined ? '-' : formatBytes(sample.netRxBytes),
        sample === undefined ? '-' : formatBytes(sample.netTxBytes),
        String(imp.resources?.wakeCount ?? '-'),
        imp.resources === undefined ? '-' : formatDuration(imp.resources.awakeMs),
      ];
    }),
  );
}

export const topCommand = defineCommand({
  name: 'top',
  description:
    "Show every imp's CPU, memory and traffic; with --human, a screen that keeps itself current",
  args: {
    once: { type: 'boolean', description: 'with --human, print the table once and exit' },
  },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const imps = await client.imps.list();

      if (!ctx.extensions.impz.isHuman || ctx.values.once === true) {
        ctx.extensions.impz.print(imps, formatTop);

        return;
      }

      const refresh = { wake: (): void => {} };

      for (const signal of ENDING_SIGNALS) {
        process.once(signal, () => {
          process.stdout.write(`${SHOW_CURSOR}\n`);
          process.exit(toSignalExitCode(signal) ?? 1);
        });
      }

      process.stdout.write(HIDE_CURSOR);

      const watchRefreshes = async (): Promise<void> => {
        try {
          await watchEvents(client, {
            onEvent: (event) => {
              if (event.ev !== 'ImpAdded' || event.reason !== 'snapshot') {
                refresh.wake();
              }
            },
          });
        } catch {
          // the clock still refreshes
        }
      };

      ignoreRejection(watchRefreshes(), 'the timer still refreshes the table');

      for (let listed = imps; ; listed = await client.imps.list()) {
        process.stdout.write(`\u001B[H\u001B[2J${formatTop(listed)}\n`);

        const waiting = Promise.withResolvers<undefined>();

        const timer = setTimeout(() => {
          waiting.resolve(undefined);
        }, TOP_REFRESH_MS);

        refresh.wake = () => {
          setTimeout(() => {
            waiting.resolve(undefined);
          }, TOP_EVENT_DEBOUNCE_MS);
        };

        await waiting.promise;

        clearTimeout(timer);
      }
    }),
});
