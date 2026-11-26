#!/usr/bin/env bash
# ==============================================================================
# FtAi Desktop — macOS 签名与公证自动化构建脚本 (Electron 版)
#
# 功能：
# 1. 自动桥接旧版 Tauri/GitLab CI 环境变量 (APPLE_* -> CSC_*)
# 2. 检查与校验 Developer ID 证书与 Apple Notarytool 公证凭据
# 3. 自动化执行前端构建、浏览器宿主编译、二进制资产装配与 electron-builder 打包
# ==============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

cd "${REPO_ROOT}"

# 解析参数
TARGET_ARCH="${1:-arm64}" # 默认 arm64，支持 x64 或 all
REQUIRE_SIGNING="${REQUIRE_SIGNING:-false}"
if [ -n "${CI_COMMIT_TAG:-}" ]; then
  REQUIRE_SIGNING="true"
fi

echo "============================================================"
echo " [macOS Build] 启动 macOS 打包流水线 (目标架构: ${TARGET_ARCH})"
echo "============================================================"

# ── 1. 环境变量桥接 (Tauri APPLE_* -> Electron CSC_* & Notarize) ───────────
if [ -n "${APPLE_CERTIFICATE:-}" ]; then
  export CSC_LINK="${APPLE_CERTIFICATE}"
fi

if [ -n "${APPLE_CERTIFICATE_PASSWORD:-}" ]; then
  export CSC_KEY_PASSWORD="${APPLE_CERTIFICATE_PASSWORD}"
fi

if [ -n "${CSC_NAME:-}" ]; then
  export CSC_NAME="$(echo "${CSC_NAME}" | sed -E 's/^(Developer ID Application|Developer ID Installer|3rd Party Mac Developer Application|3rd Party Mac Developer Installer):[[:space:]]*//')"
elif [ -n "${APPLE_SIGNING_IDENTITY:-}" ]; then
  export CSC_NAME="$(echo "${APPLE_SIGNING_IDENTITY}" | sed -E 's/^(Developer ID Application|Developer ID Installer|3rd Party Mac Developer Application|3rd Party Mac Developer Installer):[[:space:]]*//')"
fi

# Apple Notarization 凭据桥接 (electron-builder / @electron/notarize)
if [ -n "${APPLE_API_KEY_PATH:-}" ] || [ -n "${APPLE_API_KEY_FILE:-}" ]; then
  KEY_FILE="${APPLE_API_KEY_PATH:-${APPLE_API_KEY_FILE:-}}"
  export APPLE_API_KEY_ID="${APPLE_API_KEY:-}"
  export APPLE_API_KEY="${KEY_FILE}"
  export APPLE_API_KEY_FILE="${KEY_FILE}"
fi

if [ -n "${APPLE_PASSWORD:-}" ] && [ -z "${APPLE_APP_SPECIFIC_PASSWORD:-}" ]; then
  export APPLE_APP_SPECIFIC_PASSWORD="${APPLE_PASSWORD}"
fi

# ── 2. 签名与公证凭据校验 ──────────────────────────────────────────────────
HAS_SIGNING_CREDENTIALS=false
if [ -n "${CSC_LINK:-}" ] || [ -n "${CSC_NAME:-}" ]; then
  HAS_SIGNING_CREDENTIALS=true
fi

HAS_NOTARIZE_CREDENTIALS=false
if [ -n "${APPLE_API_KEY:-}" ] && [ -n "${APPLE_API_ISSUER:-}" ] && ([ -n "${APPLE_API_KEY_FILE:-}" ] || [ -n "${APPLE_API_KEY_PATH:-}" ]); then
  HAS_NOTARIZE_CREDENTIALS=true
  echo "[macOS Build] 已检测到 App Store Connect API Key 公证凭据 (Key ID: ${APPLE_API_KEY})"
elif [ -n "${APPLE_ID:-}" ] && [ -n "${APPLE_APP_SPECIFIC_PASSWORD:-}" ] && [ -n "${APPLE_TEAM_ID:-}" ]; then
  HAS_NOTARIZE_CREDENTIALS=true
  echo "[macOS Build] 已检测到 Apple ID 专用密码公证凭据 (Team ID: ${APPLE_TEAM_ID})"
fi

if [ "${REQUIRE_SIGNING}" = "true" ]; then
  echo "[macOS Build] 发布模式：强制要求签名与公证凭据完整性..."
  if [ "${HAS_SIGNING_CREDENTIALS}" != "true" ]; then
    echo "❌ 缺少代码签名凭据 (APPLE_CERTIFICATE / CSC_LINK 或 APPLE_SIGNING_IDENTITY / CSC_NAME)" >&2
    exit 1
  fi
  if [ "${HAS_NOTARIZE_CREDENTIALS}" != "true" ]; then
    echo "❌ 缺少 Apple Notarytool 公证凭据 (API Key 或 Apple ID 凭据)" >&2
    exit 1
  fi
else
  if [ "${HAS_SIGNING_CREDENTIALS}" != "true" ]; then
    echo "[macOS Build] 本地开发模式：未传入签名证书，将跳过 Developer ID 签名与公证"
    export CSC_IDENTITY_AUTO_DISCOVERY=false
  fi
fi

# ── 3. 产物构建与二进制装配 ───────────────────────────────────────────────
echo "[macOS Build] 1/3 编译渲染层前端与 Electron 主进程..."
pnpm build:electron

echo "[macOS Build] 2/3 准备原生二进制工具 (ftai-rust-host, ftai-browser-host, officecli) 与宿主运行时..."
node scripts/package/prepare-binaries.mjs
# 宿主运行时里的原生模块按本机架构安装，只能打与本机相同架构的包（见 scripts/package/prepare-host-runtime.mjs）
pnpm prepare:host-runtime

# ── 4. 执行 electron-builder 打包 ─────────────────────────────────────────
echo "[macOS Build] 3/3 运行 electron-builder 生成 macOS 安装包与更新资产..."

ARCH_FLAG="--arm64"
if [ "${TARGET_ARCH}" = "x64" ]; then
  ARCH_FLAG="--x64"
elif [ "${TARGET_ARCH}" = "all" ] || [ "${TARGET_ARCH}" = "universal" ]; then
  ARCH_FLAG="--arm64 --x64"
fi

pnpm exec electron-builder --mac ${ARCH_FLAG} --publish never

echo "============================================================"
echo " [macOS Build] ✅ 打包完成！产物已输出至 dist-package 目录："
ls -lh dist-package/*.dmg dist-package/latest-mac.yml 2>/dev/null || true
echo "============================================================"
