# e2e-ws: a WebSocket echo server on :8080, to test the wake proxy's
# WebSocket relay. A static binary on busybox keeps the image small.
# isn-probe reads the guest's TCP ISN secret, for the boot templates suite.
FROM mirror.gcr.io/library/golang:1.26-alpine@sha256:ecb67f987aa1a57794c91d19ade7ae0209f2f0f5496aaef9e6ae85ddf92d02ab AS build
WORKDIR /src
COPY ws-echo.go isn-probe.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o /ws-echo ws-echo.go \
 && CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o /isn-probe isn-probe.go

FROM mirror.gcr.io/library/busybox:1.38@sha256:850f8d5ddea5167d5818f023fbbf809d9dcffc9d3c844e597e26b27b401ab7d5
COPY --from=build /ws-echo /isn-probe /usr/local/bin/
COPY rootfs/ /
