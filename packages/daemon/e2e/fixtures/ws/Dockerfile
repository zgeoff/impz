# e2e-ws: a WebSocket echo server on :8080, to test the wake proxy's
# WebSocket relay. A static binary on busybox keeps the image small.
# isn-probe reads the guest's TCP ISN secret, for the boot templates suite.
FROM ghcr.io/zgeoff/impz-mirror/library/golang:1.26-alpine@sha256:ecb67f987aa1a57794c91d19ade7ae0209f2f0f5496aaef9e6ae85ddf92d02ab AS build
WORKDIR /src
COPY ws-echo.go isn-probe.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o /ws-echo ws-echo.go \
 && CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o /isn-probe isn-probe.go

FROM ghcr.io/zgeoff/impz-mirror/library/busybox:1.38@sha256:a46257e06c82ad85242d0d38077d0a52d9896389ca60a1a59d3463db586e5fa4
COPY --from=build /ws-echo /isn-probe /usr/local/bin/
COPY rootfs/ /
