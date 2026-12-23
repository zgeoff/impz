import * as z from 'zod';
import { defineTool } from './define-tool';
import type { Tool } from './define-tool';
import { waitForCreate } from './wait-for-create';

export const OPERATION_WAIT_TOOL: Tool = defineTool({
  name: 'operation_wait',
  scope: 'read',
  description:
    'Waits up to 50 seconds for a creation that imp_create returned as pending, and returns the new imp or why the creation failed. Call it again while the answer is pending.',
  input: z.strictObject({
    operation: z.string().min(1).describe('The operation ID that imp_create returned.'),
  }),
  annotations: { title: 'Wait for a creation', readOnlyHint: true, openWorldHint: false },
  run: async (input, context) => {
    const text = await waitForCreate(context, input.operation, context.signal);

    return { text };
  },
});
