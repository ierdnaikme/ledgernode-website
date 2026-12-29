# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e

ARG VERSION=dev
ARG REVISION=unknown
ARG CREATED=1970-01-01T00:00:00Z

# lnweb is pure Go (modernc SQLite, CGO_ENABLED=0), so the build stage always runs on the build
# platform and cross-compiles for TARGETOS/TARGETARCH: no emulation, one reviewed build path.
FROM --platform=$BUILDPLATFORM golang:1.27.5@sha256:69a66737734b5ce5a8fd0d5f4a6f2cfa052d4c5771d9617947b0603680551deb AS build

ARG TARGETOS
ARG TARGETARCH

WORKDIR /src
COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY scripts/collect-go-licenses.sh ./scripts/

# Copy only production packages. Development tools (internal/cmd/*, internal/phonesim, the
# fixtures and the browser test helpers) and spec/ never enter the build stage.
COPY cmd/lnweb/ ./cmd/lnweb/
COPY cmd/webbuild/ ./cmd/webbuild/
COPY internal/api/ ./internal/api/
COPY internal/events/ ./internal/events/
COPY internal/httpx/ ./internal/httpx/
COPY internal/inboxenv/ ./internal/inboxenv/
COPY internal/mirrorenv/ ./internal/mirrorenv/
COPY internal/pairing/ ./internal/pairing/
COPY internal/ratelimit/ ./internal/ratelimit/
COPY internal/specenc/ ./internal/specenc/
COPY internal/store/ ./internal/store/
COPY internal/tailnet/ ./internal/tailnet/
COPY internal/webpair/ ./internal/webpair/
COPY web/ ./web/

# Build the browser bundle (esbuild runs here, on the build platform, and is never linked into
# lnweb), which the binary then embeds.
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    go run ./cmd/webbuild

# Keep Go symbol metadata so binary-mode govulncheck can analyse the same build the image ships.
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH \
    go build -trimpath -o /out/lnweb ./cmd/lnweb
RUN mkdir -p /out/data

# Collect every runtime licence notice that ships beside the binary. The linked-module collector
# fails if a new production dependency has no distributable root-level licence or notice file.
# modernc SQLite and its dependencies are BSD-style; the vendored browser libraries are MIT or
# Apache-2.0 and carry their licence files under web/vendor.
COPY THIRD_PARTY_NOTICES.md /out/notices/
RUN --mount=type=cache,target=/go/pkg/mod \
    cp /usr/local/go/LICENSE /out/notices/Go-LICENSE.txt \
    && bash ./scripts/collect-go-licenses.sh /out/notices/go-modules \
    && mkdir -p /out/notices/web-vendor \
    && cd web/vendor \
    && find . -type f \( -iname 'LICENSE*' -o -iname 'NOTICE*' \) -exec cp --parents {} /out/notices/web-vendor/ \;

FROM gcr.io/distroless/static-debian13:nonroot@sha256:25ac8f0c3b2334a9eb05452266bd4697864a8c8ef0ef71e5e6480d7f92868329

ARG VERSION
ARG REVISION
ARG CREATED

LABEL org.opencontainers.image.title="LedgerNode Website" \
      org.opencontainers.image.description="Self-hosted encrypted website for the LedgerNode iPhone app" \
      org.opencontainers.image.url="https://github.com/ierdnaikme/ledgernode-website" \
      org.opencontainers.image.source="https://github.com/ierdnaikme/ledgernode-website" \
      org.opencontainers.image.documentation="https://github.com/ierdnaikme/ledgernode-website/tree/main/docs/guide" \
      org.opencontainers.image.version=$VERSION \
      org.opencontainers.image.revision=$REVISION \
      org.opencontainers.image.created=$CREATED

COPY --from=build --chown=65532:65532 /out/data /data
COPY --from=build /out/notices/ /usr/share/doc/lnweb/
COPY --from=build /out/lnweb /usr/local/bin/lnweb

USER 65532:65532
VOLUME ["/data"]

# The probe is the lnweb binary itself, in exec form: the runtime image ships no shell. Without
# --url it asks the socket in /run/lnweb if there is one, and otherwise 127.0.0.1:8080.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["/usr/local/bin/lnweb", "healthcheck"]

ENTRYPOINT ["/usr/local/bin/lnweb"]
# The deployment adds --public-host; without it only loopback Hosts are accepted.
CMD ["serve", "--data-dir", "/data", "--listen", "127.0.0.1:8080"]
