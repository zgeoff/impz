import type { Changed } from '@impz/api';
import { waitForChangeEnd } from './wait-for-change-end';
import type { ChangeWaitOptions } from './wait-for-change-end';

interface ReportWaitOptions<Report> extends ChangeWaitOptions {
  // reads the report out of the result that the operation stored
  readonly parse: (stored: unknown) => Report;
}

// Waits for the end of work on the host itself, such as a clean-up, and returns what it reported.
// Throws as `waitForChangeEnd` does when the work failed.
export async function waitForReport<Report>(
  client: Parameters<typeof waitForChangeEnd>[0],
  changed: Changed<Report>,
  options: ReportWaitOptions<Report>,
): Promise<Report> {
  if (changed.result !== null) {
    return changed.result;
  }

  const ended = await waitForChangeEnd(client, changed, options);

  return options.parse(ended?.result ?? null);
}
