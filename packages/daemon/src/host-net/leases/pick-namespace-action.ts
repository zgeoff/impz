import type { NetAttachment } from './types';

export type NamespaceAction = 'keep' | 'build' | 'move';

// What a lease's namespace needs when namespaces are on: a lease from before them moves to one,
// a namespace that a restart took is built again, and one that stands stays.
export function pickNamespaceAction(
  attachment: Pick<NetAttachment, 'kind'>,
  isNamespacePresent: boolean,
): NamespaceAction {
  if (attachment.kind === 'host-tap') {
    return 'move';
  }

  if (attachment.kind === 'netns') {
    return isNamespacePresent ? 'keep' : 'build';
  }

  throw new Error(`a ${attachment.kind} lease has no network namespace`);
}
