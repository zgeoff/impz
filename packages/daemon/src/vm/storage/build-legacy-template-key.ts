import { TEMPLATES_NAME } from './constants';

// the storage key of a boot template that an older impd built, in the templates folder
export function buildLegacyTemplateKey(key: string): string {
  return `${TEMPLATES_NAME}/${key}`;
}
