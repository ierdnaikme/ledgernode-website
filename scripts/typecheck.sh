#!/usr/bin/env bash
# Type-checks the web code with TypeScript 7 (typescript-go) built from a pinned commit.
# No Node is used anywhere.
set -euo pipefail

TSGO_TAG="typescript/v7.0.2"
TSGO_COMMIT="2bd066d87f5bafd315be9f40889d0a60b9e58e0b"
TSGO_GO="go1.27.3"

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cache="${XDG_CACHE_HOME:-${HOME}/.cache}/ln-web"
tsgo="${LNWEB_TSGO:-${cache}/tsgo-${TSGO_COMMIT}/tsgo}"

build_tsgo() {
  local tmp
  tmp="$(mktemp -d)"
  trap 'rm -rf "${tmp}"' RETURN
  echo "typecheck: building tsgo ${TSGO_TAG} (${TSGO_COMMIT})" >&2
  git -c advice.detachedHead=false clone --quiet --depth 1 --branch "${TSGO_TAG}" \
    https://github.com/microsoft/typescript-go "${tmp}/src"
  local got
  got="$(git -C "${tmp}/src" rev-parse HEAD)"
  if [[ "${got}" != "${TSGO_COMMIT}" ]]; then
    echo "typecheck: tag ${TSGO_TAG} points at ${got}, expected ${TSGO_COMMIT}; refusing to build" >&2
    return 1
  fi
  mkdir -p "$(dirname "${tsgo}")"
  (cd "${tmp}/src" && GOTOOLCHAIN="${TSGO_GO}" GOFLAGS=-mod=readonly \
    go build -trimpath -o "${tsgo}" ./cmd/tsgo)
  local ver
  ver="$("${tsgo}" --version)"
  if [[ "${ver}" != "Version 7.0.2" ]]; then
    echo "typecheck: unexpected tsgo version: ${ver}" >&2
    rm -f "${tsgo}"
    return 1
  fi
}

if [[ ! -x "${tsgo}" ]]; then
  build_tsgo
fi

cd "${root}"
status=0
echo "typecheck: main-thread program" >&2
"${tsgo}" -p web/tsconfig.json || status=1
echo "typecheck: worker program" >&2
"${tsgo}" -p web/tsconfig.worker.json || status=1
exit "${status}"
