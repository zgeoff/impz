import type * as z from 'zod';
import type { ImageInputsSchema } from './image-inputs-schema';
import type { ImageStateSchema } from './image-state-schema';

export type ImageInputs = z.infer<typeof ImageInputsSchema>;

export type ImageState = z.infer<typeof ImageStateSchema>;

export type ImageSource = ImageInputs['source'];

export interface ImageBuild {
  readonly context: string;
  readonly dockerfile?: string | undefined;
}

export interface ImageChange {
  readonly olds: Record<string, unknown>;
  readonly news: Record<string, unknown>;
  readonly isPreview: boolean;
}
