# Multi-arch (linux/amd64, linux/arm64) pinned Bun runtime image.
# Build from repository root:
#   docker build -f deploy/Dockerfile -t folio-server:0.1.0-rc.1 .
FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d

ARG FOLIO_VERSION=0.1.0-rc.1
ARG FOLIO_REVISION=unknown

LABEL org.opencontainers.image.title="Folio Server" \
      org.opencontainers.image.description="Self-hosted encrypted blob synchronization server for Folio" \
      org.opencontainers.image.source="https://github.com/yee94/Folio" \
      org.opencontainers.image.version="${FOLIO_VERSION}" \
      org.opencontainers.image.revision="${FOLIO_REVISION}"

WORKDIR /app

# Create private persistent data directory owned by the non-root bun user (uid 1000).
RUN install -d -o bun -g bun -m 0700 /data

# Per CONTRACT.md, server/ imports only Bun builtins and server/.
# Files under /app remain owned by root:root (read-only to the runtime bun user).
COPY --chown=root:root server/ /app/server/
COPY --chown=root:root deploy/healthcheck.ts /app/deploy/healthcheck.ts

# Default runtime configuration.
# FOLIO_ADMIN_TOKEN_FILE is intentionally unset by default so the Admin API stays disabled
# until explicitly enabled via a mounted read-only secret file.
ENV FOLIO_DIR=/data \
    FOLIO_HOST=0.0.0.0 \
    FOLIO_PORT=8080 \
    HOME=/tmp \
    TMPDIR=/tmp \
    BUN_INSTALL_CACHE_DIR=/tmp/.bun-cache

VOLUME ["/data"]
EXPOSE 8080

USER bun
STOPSIGNAL SIGTERM

HEALTHCHECK --interval=15s --timeout=4s --start-period=5s --retries=3 \
    CMD ["bun", "/app/deploy/healthcheck.ts"]

CMD ["bun", "server/index.ts"]
