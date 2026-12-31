import type { ImageCalls } from '../../impd/create-parts';

// What the image calls need, for an impd on which no test makes one.
export function buildStubImageCalls(): ImageCalls {
  return {
    images: {
      addImage: refuseCall,
      listImages: refuseCall,
      listImageAliases: refuseCall,
      removeImage: refuseCall,
      updateImagePin: refuseCall,
      updateImageAlias: refuseCall,
      removeImageAlias: refuseCall,
    },
    createTemplate: refuseCall,
    streamAdd: refuseCall,
    recordAdd: refuseCall,
    nowMs: refuseCall,
  };
}

function refuseCall(): never {
  throw new Error('This test makes no image call.');
}
