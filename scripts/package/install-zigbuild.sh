#!/usr/bin/env bash
# ==============================================================================
# 按平台幂等安装固定版本的 zig 与 cargo-zigbuild（供 Linux CLI 构建锁死 glibc 2.28）
# 优先走阿里云 PyPI CDN 拉取官方预编译 wheel（纯 zip 解压，无需 Python 环境），
# 失败回退官方 files.pythonhosted.org，全程严格校验 SHA-256。
# 若 PATH 中已存在 zig 与 cargo-zigbuild 则直接复用，不重复下载。
# ==============================================================================

set -euo pipefail

ZIG_VERSION="0.14.1"
CARGO_ZIGBUILD_VERSION="0.24.1"

need_zig=1
if command -v zig >/dev/null 2>&1; then
  echo "Using zig $(zig version)."
  need_zig=0
fi

need_cargo_zigbuild=1
if command -v cargo-zigbuild >/dev/null 2>&1; then
  echo "Using $(cargo-zigbuild -V)."
  need_cargo_zigbuild=0
fi

if [ "$need_zig" -eq 0 ] && [ "$need_cargo_zigbuild" -eq 0 ]; then
  exit 0
fi

INSTALL_DIR="${ZIGBUILD_INSTALL_DIR:-${HOME:?HOME is required}/.local/bin}"
SHARE_DIR="${ZIGBUILD_SHARE_DIR:-${HOME:?HOME is required}/.local/share}"

case "$(uname -s)/$(uname -m)" in
  Linux/x86_64)
    ZIG_PKG_PATH="packages/9d/ef/494f128ea7ec3345850bbd75d2cb7b987006fb5601c37543e8fa83e5e3d4/ziglang-0.14.1-py3-none-manylinux_2_12_x86_64.manylinux2010_x86_64.musllinux_1_1_x86_64.whl"
    ZIG_SHA256="6eb9d4d759b292c83810dbee2e9e8e3fbfbf01d864e6e9811bae711fd74e1c2f"
    CZB_PKG_PATH="packages/19/bd/5476661915fd4fb8bc6eb439ac2c3682a6454cfd3efb0365832e02897556/cargo_zigbuild-0.24.1-py3-none-manylinux1_x86_64.manylinux_2_5_x86_64.whl"
    CZB_SHA256="238a1ab54a95053a4eadc34775c81f795a8ad75f80bfed63f3f445f518102375"
    ;;
  Darwin/arm64)
    ZIG_PKG_PATH="packages/16/a8/6989b2d0f61f6b33ec7f711b48089fc9d1a53787ce657e81b0b941d22f59/ziglang-0.14.1-py3-none-macosx_12_0_arm64.whl"
    ZIG_SHA256="eae7d46746b8e80a4d1a8369b09f7a6aace973ee39207b1b63cfb6bb086e84dc"
    CZB_PKG_PATH="packages/49/2e/a29ea1d3da84e9a41fc29cc23d4b66bb88968853255cfe2ba218c86186b4/cargo_zigbuild-0.24.1-py3-none-macosx_10_12_universal2.macosx_10_12_x86_64.macosx_11_0_arm64.whl"
    CZB_SHA256="7b832d824bbf852b9a99b02a0dfa2166a00462fc237c2387d15a67c385755795"
    ;;
  Darwin/x86_64)
    ZIG_PKG_PATH="packages/fa/15/ff2df54335b247df74776a65904a704402904fd503fc185d386e0b03f27c/ziglang-0.14.1-py3-none-macosx_12_0_x86_64.whl"
    ZIG_SHA256="7b880229c41e822c0388318de89dffe034a146ce44a7342b7e74b167329a67b9"
    CZB_PKG_PATH="packages/49/2e/a29ea1d3da84e9a41fc29cc23d4b66bb88968853255cfe2ba218c86186b4/cargo_zigbuild-0.24.1-py3-none-macosx_10_12_universal2.macosx_10_12_x86_64.macosx_11_0_arm64.whl"
    CZB_SHA256="7b832d824bbf852b9a99b02a0dfa2166a00462fc237c2387d15a67c385755795"
    ;;
  *)
    echo "Unsupported platform for zigbuild bootstrap: $(uname -s)/$(uname -m)" >&2
    exit 1
    ;;
esac

verify_sha256() {
  local expected="$1"
  local file="$2"
  if command -v sha256sum >/dev/null 2>&1; then
    printf '%s  %s\n' "$expected" "$file" | sha256sum -c -
  else
    printf '%s  %s\n' "$expected" "$file" | shasum -a 256 -c -
  fi
}

download_verified() {
  local expected_sha256="$1"
  local dest="$2"
  shift 2
  local url
  for url in "$@"; do
    echo "Downloading ${url}..."
    if curl -fsSL --retry 3 --retry-delay 2 --connect-timeout 15 "$url" -o "$dest"; then
      if verify_sha256 "$expected_sha256" "$dest"; then
        return 0
      fi
      echo "SHA-256 mismatch for ${url}, trying next mirror..." >&2
    else
      echo "Failed to download from ${url}, trying next mirror..." >&2
    fi
    rm -f "$dest"
  done
  return 1
}

TEMP_DIR=$(mktemp -d)
trap 'rm -rf "$TEMP_DIR"' EXIT
mkdir -p "$INSTALL_DIR"

if [ "$need_zig" -eq 1 ]; then
  echo "Installing zig ${ZIG_VERSION}..."
  download_verified \
    "$ZIG_SHA256" \
    "$TEMP_DIR/ziglang.whl" \
    "https://mirrors.aliyun.com/pypi/${ZIG_PKG_PATH}" \
    "https://files.pythonhosted.org/${ZIG_PKG_PATH}"
  mkdir -p "$TEMP_DIR/zig-unpacked" "$SHARE_DIR"
  unzip -q "$TEMP_DIR/ziglang.whl" -d "$TEMP_DIR/zig-unpacked"
  ZIG_EXTRACTED_DIR="$TEMP_DIR/zig-unpacked/ziglang"
  if [ ! -f "$ZIG_EXTRACTED_DIR/zig" ]; then
    echo "The ziglang wheel does not contain ziglang/zig." >&2
    exit 1
  fi
  chmod +x "$ZIG_EXTRACTED_DIR/zig"
  ZIG_DEST="$SHARE_DIR/zig-${ZIG_VERSION}"
  rm -rf "$ZIG_DEST"
  mv "$ZIG_EXTRACTED_DIR" "$ZIG_DEST"
  ln -sfn "$ZIG_DEST/zig" "$INSTALL_DIR/zig"
  "$INSTALL_DIR/zig" version
fi

if [ "$need_cargo_zigbuild" -eq 1 ]; then
  echo "Installing cargo-zigbuild ${CARGO_ZIGBUILD_VERSION}..."
  download_verified \
    "$CZB_SHA256" \
    "$TEMP_DIR/cargo_zigbuild.whl" \
    "https://mirrors.aliyun.com/pypi/${CZB_PKG_PATH}" \
    "https://files.pythonhosted.org/${CZB_PKG_PATH}"
  mkdir -p "$TEMP_DIR/czb-unpacked"
  unzip -q "$TEMP_DIR/cargo_zigbuild.whl" -d "$TEMP_DIR/czb-unpacked"
  CZB_BIN=$(find "$TEMP_DIR/czb-unpacked" -type f -name cargo-zigbuild -print -quit)
  if [ -z "$CZB_BIN" ]; then
    echo "The cargo-zigbuild wheel does not contain cargo-zigbuild." >&2
    exit 1
  fi
  install -m 0755 "$CZB_BIN" "$INSTALL_DIR/cargo-zigbuild"
  "$INSTALL_DIR/cargo-zigbuild" -V
fi
