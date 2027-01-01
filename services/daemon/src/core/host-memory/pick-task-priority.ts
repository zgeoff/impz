import type { TaskPriority } from '@impz/shared/limits/priority-semaphore';
import type { AdmissionRequest } from './memory-admission';

export function pickTaskPriority(request: Readonly<AdmissionRequest>): TaskPriority {
  return request.isBackground === true ? 'background' : 'foreground';
}
