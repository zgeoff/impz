import type { NetworkDriver } from '../../core/drivers/network/types';
import type { NetAttachment } from './types';

export interface AttachmentDriver extends NetworkDriver {
  readonly canClose: boolean;
  readonly buildAttachment: (slot: number) => NetAttachment;
}
