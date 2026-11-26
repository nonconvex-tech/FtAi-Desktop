#!/bin/sh
# 由两份 SVG 生成电脑操控小程序的图标 ../release/icon.icns（只支持 macOS，在仓库根目录运行）。
#
# - 渲染用 Electron（Chromium），渐变与阴影与浏览器里看到的一致；缩放用系统自带的 sips，打包用 iconutil。
# - 16、32 像素用简化版 computer-use-small.svg（细节在这两个尺寸会糊成一团），64 像素及以上用完整版。
set -eu
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

pnpm exec electron "$here/render.cjs" "$here/computer-use.svg" "$work/full.png" 1024
pnpm exec electron "$here/render.cjs" "$here/computer-use-small.svg" "$work/small.png" 1024

set_="$work/icon.iconset"
mkdir "$set_"
size() { sips -z "$2" "$2" "$1" --out "$3" >/dev/null; }
size "$work/small.png" 16 "$set_/icon_16x16.png"
size "$work/small.png" 32 "$set_/icon_16x16@2x.png"
size "$work/small.png" 32 "$set_/icon_32x32.png"
size "$work/full.png" 64 "$set_/icon_32x32@2x.png"
size "$work/full.png" 128 "$set_/icon_128x128.png"
size "$work/full.png" 256 "$set_/icon_128x128@2x.png"
size "$work/full.png" 256 "$set_/icon_256x256.png"
size "$work/full.png" 512 "$set_/icon_256x256@2x.png"
size "$work/full.png" 512 "$set_/icon_512x512.png"
cp "$work/full.png" "$set_/icon_512x512@2x.png"
iconutil -c icns "$set_" -o "$here/../release/icon.icns"
echo "已生成 $here/../release/icon.icns"
