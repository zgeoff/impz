import { CHECKPOINT_TOOLS } from './checkpoint-tools';
import type { Tool } from './define-tool';
import { EXEC_TOOL, OUTPUT_TOOL, STOP_TOOL } from './exec-tool';
import { FILE_TOOLS } from './file-tools';
import { IMP_TOOLS } from './imp-tools';
import { OPERATION_WAIT_TOOL } from './operation-wait-tool';

export const TOOLS: readonly Tool[] = [
  ...IMP_TOOLS,
  OPERATION_WAIT_TOOL,
  EXEC_TOOL,
  OUTPUT_TOOL,
  STOP_TOOL,
  ...FILE_TOOLS,
  ...CHECKPOINT_TOOLS,
];
