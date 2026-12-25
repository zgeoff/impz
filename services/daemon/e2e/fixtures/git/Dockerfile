# e2e-git: git and the OpenSSH client for the ssh-agent forwarding suite.
# Commands run as `dev`, not root, so the socket's owner and the peer-uid
# check mean something; sudo lets the suite act as root and as nobody.
FROM mirror.gcr.io/library/alpine:3.25@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e
RUN apk add --no-cache git openssh-client setpriv sudo \
 && adduser -D -s /bin/sh dev \
 && echo 'dev ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/dev
USER dev
WORKDIR /home/dev
