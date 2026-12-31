import type { HostUpkeepDeps } from '../../impd/create-parts';

// the host upkeep of a test that registers the part and calls none of its procedures
export function buildStubHostUpkeep(): HostUpkeepDeps {
  return {
    facts: {
      version: '0.0.0',
      config: {
        ramBudgetMib: 0,
        defaultMemoryMib: 0,
        guestArch: 'x86_64',
        tailscaleEnabled: false,
        ksm: null,
        https: null,
        moves: { sets: false },
      },
      firecrackerVersion: null,
      systemFiles: { guestKernel: { version: null, sha256: '' }, systemDrive: { sha256: '' } },
      storageKind: 'xfs',
      imps: {
        listImpRecords: refuseCall,
        countSessions: refuseCall,
        readBootStatus: refuseCall,
        readCpuHost: refuseCall,
        readRebootReason: refuseCall,
        isUnmergeable: refuseCall,
      },
      memory: { readUsage: refuseCall, isAdmitted: refuseCall, isPriority: refuseCall },
      hardware: {
        isHugePages: false,
        host: { readKernel: refuseCall, readCpuInfo: refuseCall, hugePages: null },
        readBootTemplateCount: null,
      },
      readDiskStatus: refuseCall,
      readTailscale: refuseCall,
      readTailnetNames: null,
      readKsmStats: null,
      readRecordsStatus: refuseCall,
      readIdentityIssuer: refuseCall,
      findDefaultImage: refuseCall,
      checkArtifactFiles: refuseCall,
      isEgressEnforced: refuseCall,
    },
    work: { runGc: refuseCall, writeDatabaseCopy: refuseCall },
    readFit: refuseCall,
    requireLive: refuseCall,
    parts: [],
    listParked: refuseCall,
    clock: { now: refuseCall, schedule: refuseCall },
  };
}

function refuseCall(): never {
  throw new Error('Unexpected host upkeep call.');
}
