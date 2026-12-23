// host/Dockerfile's first line pins the same frontend, so bump both at once. It comes through
// mirror.gcr.io, Google's cache of Docker Hub, because Docker Hub answers an anonymous pull with 429
// once a shared address, such as a CI runner's, has spent its limit.
export const DOCKERFILE_FRONTEND =
  'mirror.gcr.io/docker/dockerfile:1.29@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183';
