# Bring-your-own image example: images/base plus one HTTP service on :8080,
# started by imp-agent from /etc/imp/services.d/hello.json.
#   docker build -t imp/hello images/examples/hello
# The published images/base, pinned by digest. A bump to a newer base is a
# reviewed change; check it with gh attestation verify (docs/guides/images.md).
FROM ghcr.io/zgeoff/imp-base:7.15.0@sha256:8382a397b16d38a778e5889b2bf7582c06be75e1520dc8decf3955c112fdd90f

COPY rootfs/ /
