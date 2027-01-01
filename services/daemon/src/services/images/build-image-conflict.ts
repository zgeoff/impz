import { ImageError } from './image-error';

export function buildImageConflict(name: string, message: string): ImageError {
  return new ImageError('CONFLICT', { message, data: { kind: 'image', name } });
}
