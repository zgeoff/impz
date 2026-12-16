import { TEMPLATES_NAME, TEMPLATE_STAGE_PREFIX } from './constants';

export function buildTemplateStageKey(buildId: string): string {
  return `${TEMPLATES_NAME}/${TEMPLATE_STAGE_PREFIX}${buildId}`;
}
