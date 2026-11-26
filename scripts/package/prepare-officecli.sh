#!/usr/bin/env bash

set -euo pipefail

export LANG=C
export LC_ALL=C

readonly OFFICECLI_VERSION="1.0.143"
readonly OFFICECLI_TARGETS_SUPPORTED=("aarch64-apple-darwin" "x86_64-apple-darwin")
readonly REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
readonly OUTPUT_DIR="${REPO_ROOT}/binaries"
readonly CACHE_DIR="${OFFICECLI_CACHE_DIR:-${HOME}/.cache/ft-ai-desktop/officecli}"

officecli_asset_for() {
  case "$1" in
    aarch64-apple-darwin) echo "officecli-mac-arm64" ;;
    x86_64-apple-darwin) echo "officecli-mac-x64" ;;
    *) return 1 ;;
  esac
}

officecli_sha256_for() {
  case "$1" in
    aarch64-apple-darwin) echo "2f158d46f9b6c5eb0dfe4eb02038114001e17acc47b67347417c56dcf9659096" ;;
    x86_64-apple-darwin) echo "693d243db616c74705fec9d92fdfc8a3db36acfcea378edb7264c2a30d339d9c" ;;
    *) return 1 ;;
  esac
}

officecli_arch_pattern_for() {
  case "$1" in
    aarch64-apple-darwin) echo "Mach-O 64-bit executable arm64" ;;
    x86_64-apple-darwin) echo "Mach-O 64-bit executable x86_64" ;;
    *) return 1 ;;
  esac
}

host_target() {
  case "$(uname -m)" in
    arm64) echo "aarch64-apple-darwin" ;;
    x86_64) echo "x86_64-apple-darwin" ;;
    *) echo "unsupported" ;;
  esac
}

checksum() {
  openssl dgst -sha256 "$1" | awk '{print $NF}'
}

prepare_target() {
  local target="$1" asset expected_sha256 cache_path output_path arch_pattern
  asset="$(officecli_asset_for "${target}")"
  expected_sha256="$(officecli_sha256_for "${target}")"
  arch_pattern="$(officecli_arch_pattern_for "${target}")"
  cache_path="${CACHE_DIR}/${asset}-${OFFICECLI_VERSION}"
  output_path="${OUTPUT_DIR}/officecli-${target}"

  mkdir -p "${CACHE_DIR}" "${OUTPUT_DIR}"
  if [[ ! -f "${cache_path}" ]] || [[ "$(checksum "${cache_path}")" != "${expected_sha256}" ]]; then
    local partial_path="${cache_path}.part"
    rm -f "${cache_path}" "${partial_path}"
    echo "Downloading OfficeCLI ${OFFICECLI_VERSION} for ${target}..."
    curl -fsSL --retry 3 --retry-delay 1 \
      -o "${partial_path}" \
      "https://github.com/iOfficeAI/OfficeCLI/releases/download/v${OFFICECLI_VERSION}/${asset}"
    if [[ "$(checksum "${partial_path}")" != "${expected_sha256}" ]]; then
      rm -f "${partial_path}"
      echo "OfficeCLI checksum mismatch for ${target}" >&2
      exit 1
    fi
    mv "${partial_path}" "${cache_path}"
  fi

  install -m 0755 "${cache_path}" "${output_path}"
  if ! file "${output_path}" | grep -q "${arch_pattern}"; then
    echo "bundled OfficeCLI for ${target} has the wrong architecture" >&2
    exit 1
  fi

  # 交叉架构无法在宿主执行；发布文件由固定 release、SHA256 和 Mach-O 架构共同约束。
  if [[ "${target}" == "$(host_target)" ]]; then
    local version_output
    version_output="$(
      OFFICECLI_SKIP_UPDATE=1 \
      OFFICECLI_NO_AUTO_INSTALL=1 \
      OFFICECLI_NO_AUTO_RESIDENT=1 \
      "${output_path}" --version
    )"
    if [[ "${version_output}" != "${OFFICECLI_VERSION}" ]]; then
      echo "unexpected OfficeCLI version: ${version_output}" >&2
      exit 1
    fi
  fi

  echo "Prepared ${output_path}"
}

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "bundled OfficeCLI currently supports macOS release targets only" >&2
  exit 1
fi

targets=("$@")
if [[ ${#targets[@]} -eq 0 ]]; then
  host="$(host_target)"
  if [[ "${host}" == "unsupported" ]]; then
    echo "unsupported macOS architecture: $(uname -m)" >&2
    exit 1
  fi
  targets=("${host}")
fi

for target in "${targets[@]}"; do
  if ! printf '%s\n' "${OFFICECLI_TARGETS_SUPPORTED[@]}" | grep -qx "${target}"; then
    echo "unsupported OfficeCLI target: ${target}" >&2
    exit 1
  fi
  prepare_target "${target}"
done
