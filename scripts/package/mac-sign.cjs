/**
 * electron-builder 的 mac.sign（electron-builder.yml）：照它默认的做法用 @electron/osx-sign 签整个 App，只给
 * `Helper (Plugin).app` 换一份 entitlements（resources/entitlements.mac.plugin.plist，关掉库校验）。
 *
 * 为什么单给它：TS 插件运行时由这个 Helper 以 Node 方式运行（Rust 宿主按安装说明里的 pluginNode 拉起，scripts/lib/host-install.mjs），用户装的第三方插件
 * 里按平台预编译的原生模块不是我们团队签的，开着 Hardened Runtime 的库校验加载不了；electron-builder 只分主程序与其余
 * （entitlementsInherit）两类，没法单配一个 Helper。主程序与其余 Helper 照旧。签完之后 electron-builder 照常公证。
 */
const { join } = require("node:path");

const PLUGIN_ENTITLEMENTS = join(__dirname, "..", "..", "resources", "entitlements.mac.plugin.plist");

/** osx-sign 先签 Helper 里的可执行文件、再签 Helper 本身，两者的路径都含这一段。 */
function isPluginHelper(file) {
  return file.includes(" Helper (Plugin).app");
}

/** 在 electron-builder 给的逐文件选项上，只把插件 Helper 的 entitlements 换掉。 */
function withPluginEntitlements(optionsForFile) {
  return (file) => {
    const options = optionsForFile ? optionsForFile(file) : {};
    return isPluginHelper(file) ? { ...options, entitlements: PLUGIN_ENTITLEMENTS } : options;
  };
}

/** 同 electron-builder 默认的签名：失败时隔 5 秒重试，最多 3 次（时间戳服务器偶尔不应答）。 */
async function sign(options) {
  const { signAsync } = await import("@electron/osx-sign");
  const signOptions = { ...options, optionsForFile: withPluginEntitlements(options.optionsForFile) };
  for (let attempt = 0; ; attempt++) {
    try {
      return await signAsync(signOptions);
    } catch (error) {
      if (attempt >= 3) throw error;
      console.warn(`[mac-sign] signing failed, retrying in 5s: ${error instanceof Error ? error.message : String(error)}`);
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
  }
}

module.exports = sign;
module.exports.default = sign;
module.exports.withPluginEntitlements = withPluginEntitlements;
module.exports.PLUGIN_ENTITLEMENTS = PLUGIN_ENTITLEMENTS;
