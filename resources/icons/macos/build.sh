#!/bin/sh
# 由 Icon.icon 生成 macOS 26 起使用的应用图标 Assets.car（只支持 macOS，要装 Xcode 26 或更高版本）。
#
# macOS 26 起，没有底板的图标会被系统垫上灰底，所以新系统改用白底图标；旧系统照旧用 ../icon.icns：
# - Info.plist 同时写 CFBundleIconName（Assets.car）与 CFBundleIconFile（icon.icns）；
# - actool 总会附带一份给旧系统用的位图，旧系统会优先用它而不是 icon.icns，因此用 strip-car 剔掉。
# 产物提交进仓库，打包时直接复制，打包机不需要 Xcode。
set -eu
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

xcrun actool "$here/Icon.icon" --compile "$work" --app-icon Icon --include-all-app-icons \
  --platform macosx --target-device mac --minimum-deployment-target 26.0 \
  --output-partial-info-plist "$work/info.plist" --output-format human-readable-text --warnings --errors
xcrun clang -fobjc-arc -framework Foundation "$here/strip-car.m" -o "$work/strip-car"
"$work/strip-car" "$work/Assets.car"
cp "$work/Assets.car" "$here/Assets.car"
echo "已生成 $here/Assets.car"
