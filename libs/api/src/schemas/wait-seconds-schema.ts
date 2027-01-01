import * as z from 'zod';

// how long a change may wait for its end before it answers, and none without it
export const WaitSecondsSchema = z.number().min(0).max(25).optional();
