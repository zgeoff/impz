# imp base image: Ubuntu 26.04 with the Docker engine, supervised by imp-agent.
# The agent itself comes from the imp system drive, not from this image.
# Pinned to the multi-arch index digest, so the published imp-base has a fixed
# base. Bumping it is a dependency change: review it like one.

# Pull from mirror.gcr.io, Google's cache of Docker Hub, because CI's anonymous pulls hit its limit.
FROM mirror.gcr.io/library/ubuntu:26.04@sha256:a8417def3fc37c2d8cf513fe69ef871d415a45a27847779fae461c5047710edd

# Docker's packages, at apt's exact versions. A bump is a reviewed dependency
# change: update these versions and the licence notices in notices/ together.
# scripts/release/check-base-image.sh checks the image against them.
ARG DOCKER_CE_VERSION=5:29.8.2-1~ubuntu.26.04~resolute
ARG DOCKER_CE_CLI_VERSION=5:29.8.2-1~ubuntu.26.04~resolute
ARG CONTAINERD_VERSION=2.3.6-1~ubuntu.26.04~resolute
ARG BUILDX_VERSION=0.37.1-1~ubuntu.26.04~resolute

# sha256 of Docker's apt signing key (fingerprint 9DC8 5822 9FC7 DD38 854A
# E2D8 8D81 803C 0EBF CD88), the key apt trusts for the packages above
ARG DOCKER_APT_GPG_SHA256=1500c1f56fa9e26b9b8f42452a553675796ade0807cdce11975eb98170b3a570

ARG DEBIAN_FRONTEND=noninteractive

# git stays: coding agents clone and commit, and it costs about 20 MB.
# With busybox-static (about 2 MB), you can serve HTTP from an image built FROM
# this one, using `busybox httpd` and no apt-get step.
# the pipe feeds echo into `sha256sum -c`, where only the check can fail
# hadolint ignore=DL4006
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl iproute2 iptables procps sudo less vim-tiny \
      openssh-client git busybox-static \
 && install -m 0755 -d /etc/apt/keyrings \
 && curl --retry 5 -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc \
 && echo "$DOCKER_APT_GPG_SHA256  /etc/apt/keyrings/docker.asc" | sha256sum -c - \
 && echo "deb [signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu resolute stable" \
      > /etc/apt/sources.list.d/docker.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends \
      "docker-ce=$DOCKER_CE_VERSION" "docker-ce-cli=$DOCKER_CE_CLI_VERSION" \
      "containerd.io=$CONTAINERD_VERSION" "docker-buildx-plugin=$BUILDX_VERSION" \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/*.bin /var/log/apt /var/log/dpkg.log \
      /var/log/alternatives.log /var/cache/debconf/*-old /var/lib/dpkg/*-old

# Docker's packages ship no copyright file, so install-notices.sh copies the
# upstream LICENSE and NOTICE of each installed version from
# notices/<package>/<version>/, which holds the files from that version's
# source tag. The step runs with no network, so the build never depends on
# raw.githubusercontent.com. A version bump without a matching folder fails
# here and names the files to fetch: read their text in the diff before you
# commit them.
RUN --network=none \
    --mount=type=bind,source=notices,target=/tmp/notices \
    --mount=type=bind,source=install-notices.sh,target=/tmp/install-notices.sh \
    /tmp/install-notices.sh /tmp/notices /usr/share/doc

COPY rootfs/ /
