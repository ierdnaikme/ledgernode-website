#!/usr/bin/env bash
# Collect the licence texts for every Go module linked into the production lnweb binary.
#
# Usage:
#   scripts/collect-go-licenses.sh OUTPUT_DIRECTORY [PACKAGE]
#
# The output hierarchy preserves each module path and version. The script fails closed when a
# linked module has no root-level LICENCE, LICENSE, COPYING, or NOTICE file, so adding a dependency
# cannot silently omit its redistribution text from the runtime image.
set -euo pipefail

if [[ $# -lt 1 || $# -gt 2 ]]; then
  echo "usage: scripts/collect-go-licenses.sh OUTPUT_DIRECTORY [PACKAGE]" >&2
  exit 2
fi

output_directory="$1"
production_package="${2:-./cmd/lnweb}"
repository_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

mkdir -p "${output_directory}"
manifest="${output_directory}/MODULES.txt"
: >"${manifest}"

while IFS=$'\t' read -r module_path module_version module_directory; do
  [[ -n "${module_path}" ]] || continue
  if [[ -z "${module_version}" || -z "${module_directory}" || ! -d "${module_directory}" ]]; then
    echo "cannot locate linked module ${module_path}@${module_version}" >&2
    exit 1
  fi
  case "${module_path}" in
    /* | .* | */../* | */.. | *$'\n'*)
      echo "unsafe Go module path in dependency graph: ${module_path}" >&2
      exit 1
      ;;
  esac

  destination="${output_directory}/${module_path}@${module_version}"
  mkdir -p "${destination}"
  found=false
  while IFS= read -r notice; do
    [[ -n "${notice}" ]] || continue
    cp "${notice}" "${destination}/$(basename "${notice}")"
    found=true
  done < <(
    find "${module_directory}" -maxdepth 1 -type f \
      \( -iname 'license*' -o -iname 'licence*' -o -iname 'copying*' -o -iname 'notice*' \) \
      -print | LC_ALL=C sort
  )
  if [[ "${found}" != true ]]; then
    echo "linked module has no root-level licence or notice: ${module_path}@${module_version}" >&2
    exit 1
  fi
  printf '%s@%s\n' "${module_path}" "${module_version}" >>"${manifest}"
done < <(
  cd "${repository_root}"
  CGO_ENABLED=0 go list -deps \
    -f '{{with .Module}}{{if not .Main}}{{.Path}}{{"\t"}}{{.Version}}{{"\t"}}{{.Dir}}{{end}}{{end}}' \
    "${production_package}" | LC_ALL=C sort -u
)

if [[ ! -s "${manifest}" ]]; then
  echo "production package resolved no external Go modules: ${production_package}" >&2
  exit 1
fi

echo "collected $(wc -l <"${manifest}" | tr -d ' ') linked Go module licence sets in ${output_directory}"
