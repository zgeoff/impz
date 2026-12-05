import * as z from 'zod';

export const MAX_LABELS = 32;
const LABEL_TEXT = /^[a-z0-9._-]{1,63}$/u;

export const LabelsSchema = z
  .record(
    z.string().regex(LABEL_TEXT, 'a label key is 1 to 63 of a-z, 0-9, -, _ and .'),
    z.string().regex(LABEL_TEXT, 'a label value is 1 to 63 of a-z, 0-9, -, _ and .'),
  )
  .refine((labels) => Object.keys(labels).length <= MAX_LABELS, `at most ${MAX_LABELS} labels`)
  .readonly();
