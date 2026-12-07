import { EventCursorSchema } from '@impz/api';
import type { ImpEvent } from '@impz/api';
import { P, match } from 'ts-pattern';
import * as z from 'zod';
import type { ImpGuard } from '../imp-guard';
import { defineTool } from './define-tool';
import type { Tool } from './define-tool';
import type { ToolClient } from './tool-client';

export const EVENT_TOOL: Tool = defineTool({
  name: 'imp_event_list',
  scope: 'read',
  description:
    "Read what happened to the imps, oldest first, one page per call. With no after, it returns each imp as it is now and a cursor; pass the after and logId it returns to read only what happened since. A Reset event means the events since the cursor are gone, and each imp as it is now follows. An ImpChanged event's reason says what changed, such as slept, woke or failed.",
  input: z.strictObject({
    after: EventCursorSchema.shape.after.describe('The after of the last call; omit it at first'),
    logId: EventCursorSchema.shape.logId.describe('The logId of the last call'),
    limit: z
      .int()
      .min(1)
      .max(1000)
      .optional()
      .describe(
        'The most events to return after a valid cursor, 100 when omitted. A call with no after, and a Reset, return every imp whatever the limit',
      ),
  }),
  annotations: { title: 'List imp events', readOnlyHint: true, openWorldHint: false },
  run: async (input, context) => {
    const page = await context.client.events.list(input);
    const projects = await readProjects(context.client, page.events);

    return {
      data: {
        ...page,
        events: page.events.filter((event) => isAllowedEvent(context.guard, projects, event)),
      },
    };
  },
});

// An event of a checkpoint, a governor decision or an exec names its imp by ID and plain name, so
// the project comes from the imp as listed now, or as an event of this page shows it.
async function readProjects(
  client: ToolClient,
  events: readonly ImpEvent[],
): Promise<ReadonlyMap<string, string | null>> {
  const projects = new Map<string, string | null>();

  if (!events.some((event) => 'impId' in event)) {
    return projects;
  }

  for (const imp of await client.imps.list()) {
    projects.set(imp.id, imp.project ?? null);
  }

  for (const event of events) {
    if ('imp' in event) {
      projects.set(event.imp.id, event.imp.project ?? null);
    }
  }

  return projects;
}

function isAllowedEvent(
  guard: ImpGuard,
  projects: ReadonlyMap<string, string | null>,
  event: ImpEvent,
): boolean {
  return match(event)
    .with({ ev: P.union('Reset', 'Position') }, () => true)
    .with({ ev: P.union('ImpAdded', 'ImpChanged', 'ImpRemoved') }, (changed) =>
      guard.isListed({
        id: changed.imp.id,
        project: changed.imp.project ?? null,
        name: changed.imp.name,
      }),
    )
    .with(
      { ev: P.union('CheckpointAdded', 'CheckpointRemoved', 'GovernorDecision', 'AgentExec') },
      (named) =>
        guard.isListed({
          id: named.impId ?? null,
          project: named.impId === undefined ? undefined : projects.get(named.impId),
          name: named.name,
        }),
    )
    .otherwise(() => false);
}
