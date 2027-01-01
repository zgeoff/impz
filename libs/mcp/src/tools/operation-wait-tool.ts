import * as z from 'zod';
import { defineTool } from './define-tool';
import type { Tool } from './define-tool';
import { waitForChange } from './wait-for-change';

export const OPERATION_WAIT_TOOL: Tool = defineTool({
  name: 'operation_wait',
  scope: 'read',
  description:
    'Waits up to 50 seconds for work that another tool returned as pending, such as a creation or a restore. Returns the imp it changed, or why the work failed. Call it again while the answer is pending.',
  input: z.strictObject({
    operation: z.string().min(1).describe('The operation ID from the pending answer.'),
  }),
  annotations: { title: 'Wait for an operation', readOnlyHint: true, openWorldHint: false },
  run: async (input, context) => {
    const text = await waitForChange(context, { operationID: input.operation, doing: 'running' });

    return { text };
  },
});
