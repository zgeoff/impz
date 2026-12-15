import * as z from 'zod';

// The undo record of a start's mark: the mark wrote a history and had yet to take the imp, or, with
// no field, it may have marked the imp. A start that 9.0.0-rc left open records no field.
export const MarkUndoSchema = z.object({ isBeforeMark: z.literal(true).optional() });

export type MarkUndo = z.infer<typeof MarkUndoSchema>;
