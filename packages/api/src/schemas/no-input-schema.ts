import * as z from 'zod';

// The input of a procedure that takes none. A procedure with no input schema hands any input to its
// handler, so one that takes nothing says so, and refuses a field.
export const NoInputSchema = z.strictObject({}).optional();
