FROM debian:trixie-slim AS toolchain
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl clang libc6-dev libsqlite3-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY workspace.blood .
RUN set -eu; \
    version=$(awk -F'"' '/toolchain:/ {print $2}' workspace.blood); \
    test "$version" = 0.0.28; \
    case "$(dpkg --print-architecture)" in \
        amd64) arch=x86_64; sha=6722f48ec0407017595c0539682077132385607710f1657e3766884a6483365b ;; \
        arm64) arch=arm64; sha=657610f36a2c0b04148a651f2f1308f58ef304e11f2991a4b7e0ad2207db1bce ;; \
        *) exit 1 ;; \
    esac; \
    curl -qfsSL --retry 3 "https://github.com/anomalyco/blood/releases/download/v$version/blood-$version-linux-$arch.tar.gz" -o /tmp/compiler.tar.gz; \
    echo "$sha  /tmp/compiler.tar.gz" | sha256sum -c -; \
    mkdir /opt/blood; tar -xzf /tmp/compiler.tar.gz -C /opt/blood; rm /tmp/compiler.tar.gz

FROM toolchain AS build
COPY native/contract/*.blood native/contract/
COPY native/sqlite/*.blood native/sqlite/sqlite_shim.c native/sqlite/
COPY server/*.blood server/
COPY cli/admin/*.blood cli/admin/
RUN sed -i 's/^    members:.*/    members: ["native\/contract", "native\/sqlite", "server", "cli\/admin"]/' workspace.blood \
    && mkdir /out \
    && /opt/blood/blood build fsrv.main --release -o /out/folio-server \
    && /opt/blood/blood build fadmin.main --release -o /out/folio-admin

FROM debian:trixie-slim
ARG FOLIO_VERSION=0.1.0-rc.5
ARG FOLIO_REVISION=unknown
LABEL org.opencontainers.image.source="https://github.com/yee94/Folio" \
      org.opencontainers.image.version="${FOLIO_VERSION}" \
      org.opencontainers.image.revision="${FOLIO_REVISION}"
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl libsqlite3-0 \
    && rm -rf /var/lib/apt/lists/* && install -d -o 1000 -g 1000 -m 0700 /data
COPY --from=build /out/ /usr/local/bin/
ENV FOLIO_DIR=/data FOLIO_HOST=0.0.0.0 FOLIO_PORT=8080 HOME=/tmp
VOLUME ["/data"]
EXPOSE 8080
USER 1000:1000
HEALTHCHECK --interval=15s --timeout=4s --start-period=5s --retries=3 CMD curl -qfsS --max-time 3 "http://127.0.0.1:${FOLIO_PORT}/readyz" >/dev/null || exit 1
CMD ["folio-server"]
