import { isRecord } from '@zgeoff/std';
import * as z from 'zod';

export const HasNoProtoKey = z.custom<unknown>(
  (value) => !isRecord(value) || !Object.hasOwn(value, '__proto__'),
);
