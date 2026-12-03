// Docker Hub limits anonymous pulls and the e2e runners have no account, so each reference goes
// through this repository's mirror on ghcr.io, pinned to Docker Hub's own index digest, which
// `bun run ci:mirror-images` fills. Fixture Dockerfiles keep the full reference inline.
export const E2E_IMAGES = {
  busybox:
    'ghcr.io/zgeoff/impz-mirror/library/busybox:1.37@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec',
  busyboxOld:
    'ghcr.io/zgeoff/impz-mirror/library/busybox:1.36.1@sha256:73aaf090f3d85aa34ee199857f03fa3a95c8ede2ffd4cc2cdb5b94e566b11662',
  alpine:
    'ghcr.io/zgeoff/impz-mirror/library/alpine:3.20@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc',
  helloWorld:
    'ghcr.io/zgeoff/impz-mirror/library/hello-world:latest@sha256:1e4c05b897a751332ce85c7e9449da2d93514ea2dea6dbb0e2753c9e949b2bfa',
  nginx:
    'ghcr.io/zgeoff/impz-mirror/library/nginx:alpine@sha256:7fc0fb4af7bf006aeb31aea88069976060f8f0a0a86b667126742cc17f4e31ae',
  registry:
    'ghcr.io/zgeoff/impz-mirror/library/registry:2@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373',
  registry3:
    'ghcr.io/zgeoff/impz-mirror/library/registry:3@sha256:82f6ff4a7f982960c8aa51617fea3aabc485df6e55cce80d22deb1de36f1bc3c',
  debianTrixie:
    'ghcr.io/zgeoff/impz-mirror/library/debian:trixie@sha256:3cda3ca472ce45507a5109c6a3907093e24d9ae67d55954c9a07a45665dafba2',
  debianTrixieSlim:
    'ghcr.io/zgeoff/impz-mirror/library/debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0',
  ubuntu2404:
    'ghcr.io/zgeoff/impz-mirror/library/ubuntu:24.04@sha256:562111b88caa79c71391c0c4d3c2114a7d5c35915c20561fd893cb1e07929e6b',
  ubuntu2604:
    'ghcr.io/zgeoff/impz-mirror/library/ubuntu:26.04@sha256:d66b366dac61b575bee2aef07e9c26e8070096fbe84a3d4d3eb0da069b5d76db',
} as const;
