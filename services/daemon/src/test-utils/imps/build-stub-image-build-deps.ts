import type { ImageBuildDeps } from '../../impd/create-parts';

// What the image builds need, for an impd on which no test builds an image.
export function buildStubImageBuildDeps(): ImageBuildDeps {
  return {
    images: { buildTag: 'stub', checkImage: refuseCall, withHelper: refuseCall },
    rules: {
      readPlatform: refuseCall,
      readInspect: refuseCall,
      checkRegistry: refuseCall,
      formatKey: refuseCall,
      checkPlatform: refuseCall,
      pickRepoDigest: refuseCall,
      formatFailure: refuseCall,
      runPull: refuseCall,
    },
    withRoom: refuseCall,
    settings: { uploadFolder: '/nonexistent', maxContextBytes: 0 },
    streamBuild: refuseCall,
    checkHost: refuseCall,
    recordBuild: refuseCall,
    formatRefusal: refuseCall,
    nowMs: refuseCall,
    startTimer: refuseCall,
    log: { info: refuseCall, warn: refuseCall, error: refuseCall },
  };
}

function refuseCall(): never {
  throw new Error('This test builds no image.');
}
