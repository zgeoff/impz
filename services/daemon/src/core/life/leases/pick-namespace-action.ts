import { match } from 'ts-pattern';
import type { NetAttachment } from '../../drivers/network/slot-lease';

export type NamespaceAction = 'keep' | 'build' | 'move';

// What a lease's namespace needs when namespaces are on: a lease from before them moves to one,
// a namespace that a restart took is built again, and one that stands stays.
export function pickNamespaceAction(
  attachment: Pick<NetAttachment, 'kind'>,
  isNamespacePresent: boolean,
): NamespaceAction {
  return match(attachment.kind)
    .with('host-tap', () => 'move' as const)
    .with('netns', () => (isNamespacePresent ? ('keep' as const) : ('build' as const)))
    .with('datagram', () => {
      throw new Error('a datagram lease has no network namespace');
    })
    .exhaustive();
}
