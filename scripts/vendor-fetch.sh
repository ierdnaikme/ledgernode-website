#!/usr/bin/env bash
# Downloads the pinned browser dependencies from the npm registry with curl (never the npm
# client), verifies each tarball against the registry's published sha512 integrity before
# extracting anything, extracts only the listed files into web/vendor/<dir>/, and writes
# web/vendor/manifest.json. Re-running produces a byte-identical manifest.
set -euo pipefail

# Single source of truth: name|version|vendor dir|SPDX licence|pinned sha512 SRI|files to extract
# (space separated, relative to the tarball's package/ directory).
LIBRARIES=(
  "preact|11.2.0|preact|MIT|sha512-/HfHI/7N84e6GrWBJ3J280z3mLaRJiDcSvj/A+y/4AbLnND/1UlGHe1sR6oYuTGwId0nP7dqDU9OnLxMPZ7xBg==|LICENSE dist/preact.mjs hooks/dist/hooks.mjs jsx-runtime/dist/jsxRuntime.mjs src/index.d.ts src/jsx.d.ts src/dom.d.ts hooks/src/index.d.ts jsx-runtime/src/index.d.ts"
  "@preact/signals|2.11.4|preact-signals|MIT|sha512-Rb+5RPo9gWSaHtzJeauhHxiC8KP/IF2DEPkHPEOGOnuy2wnJzRqyeLRankUCYd6ADqtxS6GnWGv6Ie343d8aYw==|LICENSE dist/signals.mjs dist/signals.d.ts"
  "@preact/signals-core|1.14.5|preact-signals-core|MIT|sha512-vcRv7Ityz5JVmeiVqIluLFzT/PDS/AlhHUpw3/aUWqcVUs6bDGIPXE/6RSC4evBNWYvnniozg5Syfj33al3gkg==|LICENSE dist/signals-core.mjs dist/signals-core.d.ts"
  "echarts|6.1.0|echarts|Apache-2.0|sha512-q0yaFPggC9FUdsWH4blavRWFmxdrIodbkoKNAjJudAI6CA9gNPxHtV2RcZNEepZVlk4yvBYkOkbk6HIVpIyHZA==|LICENSE NOTICE licenses/LICENSE-d3 dist/echarts.esm.min.mjs types/dist/echarts.d.ts"
  "@sqlite.org/sqlite-wasm|3.54.1-build1|sqlite-wasm|Apache-2.0|sha512-foW427VBLJ3G87bsnvQTZCc9zYe0Fq1wH0pz1I6BlKLKXcArIAyTkHtq0iT2llmhcMQt9T/p6l5PpQQh+6O8uQ==|package.json dist/index.mjs dist/index.d.mts dist/sqlite3.wasm"
  "uqr|0.1.3|uqr|MIT|sha512-0rjE8iEJe4YmT9TOhwsZtqCMRLc5DXZUI2UEYUUg63ikBkqqE5EYWaI0etFe/5KUcmcYwLih2RND1kq+hrUJXA==|LICENSE dist/index.mjs dist/index.d.ts"
)

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
vendor="${root}/web/vendor"
registry="https://registry.npmjs.org"

tmp="$(mktemp -d)"
trap 'rm -rf "${tmp}"' EXIT

if command -v sha256sum >/dev/null 2>&1; then
  sha256() { sha256sum "$1" | cut -d' ' -f1; }
else
  sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }
fi

fetch() {
  curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 "$@"
}

mkdir -p "${vendor}"
: >"${tmp}/libs.jsonl"

for entry in "${LIBRARIES[@]}"; do
  IFS='|' read -r name version dir licence expected_integrity files <<<"${entry}"
  echo "vendor: ${name}@${version}" >&2
  work="${tmp}/work-${dir}"
  mkdir -p "${work}"

  fetch -o "${work}/meta.json" "${registry}/${name}/${version}"
  tarball="$(jq -r '.dist.tarball' "${work}/meta.json")"
  integrity="$(jq -r '.dist.integrity' "${work}/meta.json")"
  registry_licence="$(jq -r '.license' "${work}/meta.json")"
  if [[ "${tarball}" != https://registry.npmjs.org/* ]]; then
    echo "vendor: unexpected tarball URL for ${name}: ${tarball}" >&2
    exit 1
  fi
  if [[ "${integrity}" != "${expected_integrity}" ]]; then
    echo "vendor: registry integrity mismatch for ${name}@${version}" >&2
    echo "  pinned:   ${expected_integrity}" >&2
    echo "  registry: ${integrity}" >&2
    exit 1
  fi
  if [[ "${registry_licence}" != "${licence}" ]]; then
    echo "vendor: ${name} licence is ${registry_licence} in the registry, expected ${licence}" >&2
    exit 1
  fi

  fetch -o "${work}/pkg.tgz" "${tarball}"
  got="sha512-$(openssl dgst -sha512 -binary "${work}/pkg.tgz" | openssl base64 -A)"
  if [[ "${got}" != "${expected_integrity}" ]]; then
    echo "vendor: integrity mismatch for ${name}@${version}" >&2
    echo "  pinned:   ${expected_integrity}" >&2
    echo "  download: ${got}" >&2
    exit 1
  fi

  members=()
  for f in ${files}; do
    members+=("package/${f}")
  done
  mkdir -p "${work}/out"
  tar -xzf "${work}/pkg.tgz" -C "${work}/out" "${members[@]}"

  rm -rf "${vendor:?}/${dir}"
  mkdir -p "${vendor}/${dir}"
  : >"${work}/files.jsonl"
  for f in $(tr " " "\n" <<<"${files}" | LC_ALL=C sort); do
    mkdir -p "${vendor}/${dir}/$(dirname "${f}")"
    cp "${work}/out/package/${f}" "${vendor}/${dir}/${f}"
    chmod 644 "${vendor}/${dir}/${f}"
    jq -n -c --arg path "${dir}/${f}" --arg sha256 "$(sha256 "${vendor}/${dir}/${f}")" \
      '{path: $path, sha256: $sha256}' >>"${work}/files.jsonl"
  done

  jq -n -c --arg name "${name}" --arg version "${version}" --arg source "${tarball}" \
    --arg integrity "${integrity}" --arg licence "${licence}" --slurpfile files "${work}/files.jsonl" \
    '{name: $name, version: $version, source: $source, integrity: $integrity, licence: $licence,
      files: ($files | sort_by(.path))}' >>"${tmp}/libs.jsonl"
done

jq -S -s '{libraries: (sort_by(.name))}' "${tmp}/libs.jsonl" >"${vendor}/manifest.json"
echo "vendor: wrote ${vendor}/manifest.json" >&2
