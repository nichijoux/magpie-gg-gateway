# Extend the same official image/tag as the existing Magpie deployment.
ARG MAGPIE_IMAGE=ghcr.io/yetone/magpie:latest
FROM $MAGPIE_IMAGE
USER root
RUN sed -i 's|http://deb.debian.org/|https://deb.debian.org/|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends chromium-headless-shell fonts-liberation \
    && rm -rf /var/lib/apt/lists/* \
    && test -x /usr/lib/chromium/chromium-headless-shell
COPY package.json index.mjs /opt/magpie-gg-gateway/
COPY src/*.mjs /opt/magpie-gg-gateway/src/
COPY docker/check.mjs /opt/magpie-gg-gateway/docker/check.mjs
RUN cd /opt/magpie-gg-gateway && chmod 0755 . src docker \
    && chmod 0644 package.json index.mjs src/*.mjs docker/check.mjs
USER nonroot
ENV GGGATEWAY_ENGINE=browser GGGATEWAY_BROWSER_PATH=/usr/lib/chromium/chromium-headless-shell
RUN test -r /opt/magpie-gg-gateway/index.mjs && test ! -w /opt/magpie-gg-gateway/index.mjs \
    && node --check /opt/magpie-gg-gateway/docker/check.mjs
