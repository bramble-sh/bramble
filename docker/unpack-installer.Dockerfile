# syntax=docker/dockerfile:1
#
# 7-Zip, for verify-release.ts to take the signed files out of a published Windows installer. It comes
# from the Debian after 13, by dated snapshot: 13's own (25.01) takes one of NSIS 3.11's commands for
# damage and then leaves the uninstaller out. Its libraries are the ones 13 has.

FROM debian:13@sha256:9c6e381421d0f48d1b8133e573f33c185ee16cbf505eda9c4a8a4791b25ea8a6

RUN rm /etc/apt/sources.list.d/debian.sources \
    && echo 'deb [check-valid-until=no signed-by=/usr/share/keyrings/debian-archive-keyring.pgp] http://snapshot.debian.org/archive/debian/20261219T201429Z forky main' \
      > /etc/apt/sources.list \
    && apt-get update && apt-get install -y --no-install-recommends 7zip \
    && rm -rf /var/lib/apt/lists/*
