import type { HugePages } from '../../../vm/runtime';
import type { VmRuntime } from '../../../vm/runtime/vm-runtime';

// A load or resume failure is the template's own, and so is a parked agent that
// never answers, unless the host was too busy for it: the template store tells
// those apart. A failure after the claim is the imp's.
export type TemplateFault = 'load' | 'agent' | null;

export interface TemplateShape {
  readonly vcpus: number;
  readonly memoryMib: number;

  // the host's own pages when left out
  readonly hugePages?: HugePages;
}

// what a build notes before its VM starts, so that the next impd can charge or clear it
interface TemplateBuildIntent {
  readonly vmID: string;
  readonly memoryMib: number;
  readonly poolMib: number;
  readonly pid?: number | undefined;
}

interface TemplateWorkEntry {
  readonly work: string;
  readonly apiSocket: string;
  readonly intent: TemplateBuildIntent | null;
  readonly isBuild: boolean;
  readonly group: { readonly vmId: string } | null;
  readonly launchUnreadable: boolean;
  readonly processes: Parameters<VmRuntime['probeBuildGone']>[2];
}

// the work folders of builds, and the processes that the driver recorded in each
export interface TemplateWork {
  readonly list: (dataDir: string) => readonly TemplateWorkEntry[];
  readonly readIntent: (work: string) => TemplateBuildIntent | null;
  readonly writeIntent: (work: string, intent: TemplateBuildIntent) => void;
}
