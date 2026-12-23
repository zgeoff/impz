import type { RecordedRequest } from '../types';

// a record whose body the proxy fills as it reads it
export type PendingRecord = Omit<RecordedRequest, 'body'> & { body: string };
