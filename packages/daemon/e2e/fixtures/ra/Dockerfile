# e2e-ra: busybox and ra-send, so the ipv6 suite can play a guest that
# tries to be its host's router. A static binary keeps the image small.
FROM ghcr.io/zgeoff/impz-mirror/library/golang:1.26-alpine@sha256:ecb67f987aa1a57794c91d19ade7ae0209f2f0f5496aaef9e6ae85ddf92d02ab AS build
WORKDIR /src
COPY ra-send.go .
RUN CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o /ra-send ra-send.go

FROM ghcr.io/zgeoff/impz-mirror/library/busybox:1.38@sha256:a46257e06c82ad85242d0d38077d0a52d9896389ca60a1a59d3463db586e5fa4
COPY --from=build /ra-send /usr/local/bin/ra-send
