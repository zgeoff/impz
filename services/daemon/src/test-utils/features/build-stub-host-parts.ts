import { GuestArchSchema } from '@impz/api';
import * as z from 'zod';
import type { HostPart } from '../../core/definition/host-part';
import type { BackupHostParts, SavedImages } from '../../features/backups/types';

const StubImagesSchema = z.array(
  z.object({ filesID: z.string(), name: z.string(), digest: z.string(), arch: GuestArchSchema }),
);

// Parts of a host that has nothing: they read what a backup says of images, and bring nothing back.
export function buildStubHostParts(): BackupHostParts {
  const images: HostPart<SavedImages> = {
    name: 'images',
    isSensitive: false,
    read: () => Promise.resolve({ value: [], files: [] }),
    parse: (value) => {
      const parsed = StubImagesSchema.safeParse(value);

      return parsed.success
        ? {
            images: parsed.data,
            restore: () => Promise.resolve({ restored: [], left: [] }),
            restoreImage: () => Promise.resolve([]),
          }
        : null;
    },
  };

  return { images, others: [buildStubPart('secrets'), buildStubPart('access')] };
}

function buildStubPart(name: string): HostPart {
  return {
    name,
    isSensitive: true,
    read: () => Promise.resolve({ value: [], files: [] }),
    parse: () => ({ restore: () => Promise.resolve({ restored: [], left: [] }) }),
  };
}
