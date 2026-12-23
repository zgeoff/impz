import type { TestExecSize } from '../types';

// the size agent/internal/feature/launch/launch.go gives a terminal that asks for none
const DEFAULT_SIZE: TestExecSize = { cols: 80, rows: 24 };

export function readTerminalSize(
  request: Readonly<{ cols?: number | undefined; rows?: number | undefined }>,
): TestExecSize {
  const cols = request.cols ?? 0;
  const rows = request.rows ?? 0;

  return cols === 0 || rows === 0 ? DEFAULT_SIZE : { cols, rows };
}
