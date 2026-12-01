// Docker Hub limits anonymous pulls and the e2e runners have no account, so each reference goes
// through Google's public cache of Docker Hub, pinned to Docker Hub's own index digest.
// Fixture Dockerfiles keep the full reference inline.
export const E2E_IMAGES = {
  busybox:
    'mirror.gcr.io/library/busybox:1.37@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec',
  busyboxOld:
    'mirror.gcr.io/library/busybox:1.36.1@sha256:73aaf090f3d85aa34ee199857f03fa3a95c8ede2ffd4cc2cdb5b94e566b11662',
  alpine:
    'mirror.gcr.io/library/alpine:3.20@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc',
  helloWorld:
    'mirror.gcr.io/library/hello-world:latest@sha256:1e4c05b897a751332ce85c7e9449da2d93514ea2dea6dbb0e2753c9e949b2bfa',
  nginx:
    'mirror.gcr.io/library/nginx:alpine@sha256:7fc0fb4af7bf006aeb31aea88069976060f8f0a0a86b667126742cc17f4e31ae',
  registry:
    'mirror.gcr.io/library/registry:2@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373',
} as const;
