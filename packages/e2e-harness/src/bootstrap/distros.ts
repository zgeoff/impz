import * as z from 'zod';
import { E2E_IMAGES } from '../e2e-images';

export const DistroSchema = z.enum(['debian', 'ubuntu24', 'ubuntu26']);

export type Distro = z.infer<typeof DistroSchema>;

interface DistroImage {
  readonly base: string;
  readonly extra: string;
}

// Vultr's Ubuntu images ship ufw enabled; the test does the same.
export const DISTROS: Readonly<Record<Distro, DistroImage>> = {
  debian: { base: E2E_IMAGES.debianTrixie, extra: '' },
  ubuntu24: { base: E2E_IMAGES.ubuntu2404, extra: 'ufw' },
  ubuntu26: { base: E2E_IMAGES.ubuntu2604, extra: 'ufw' },
};
