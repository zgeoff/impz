import * as z from 'zod';
import { GuestLinkSchema } from '../core/drivers/network/guest-link-schema';
import { SnapshotMetaSchema } from '../core/life/saved-memory/snapshot-meta';

// What the memory of a moving imp was saved with, as the two hosts write it to each other
export const MemoryNotesSchema = z.object({ meta: SnapshotMetaSchema, link: GuestLinkSchema });
