import type { StreamClient } from '@wringer/stream';
import { collectImpEvents } from './collect-imp-events.ts';
import type { ImpEventStep } from './collect-imp-events.ts';

// Reads what `impz events` printed since `use` last marked the stream, and keeps the events of the
// imp with the name, in order. It checks nothing: the agent reads the events and decides.
export async function readImpEvents(
  client: StreamClient,
  name: string,
): Promise<{ readonly events: ImpEventStep[] }> {
  const lines: string[] = [];
  let from: number | undefined;

  for (;;) {
    const slice = await client.read({ name: 'events', ...(from === undefined ? {} : { from }) });

    lines.push(...slice.records.map((record) => record.line));

    if (!slice.more) {
      return { events: collectImpEvents(lines, name) };
    }

    from = slice.cursor;
  }
}
