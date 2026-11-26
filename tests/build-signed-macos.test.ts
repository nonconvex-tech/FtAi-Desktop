import { describe, test, expect } from "vitest";
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { APP_DISPLAY_NAME, APP_INTERNAL_NAME } from "@shared/app-name";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const rootDir = resolve(__dirname, "..");

describe("macOS 代码签名与公证脚本测试 (scripts/package/build-signed-macos.sh)", () => {
  test("发布模式下缺少签名凭据时安全阻断并退出", () => {
    expect(() => {
      execSync("bash scripts/package/build-signed-macos.sh arm64", {
        cwd: rootDir,
        env: {
          ...process.env,
          REQUIRE_SIGNING: "true",
          APPLE_CERTIFICATE: "",
          CSC_LINK: "",
          APPLE_SIGNING_IDENTITY: "",
          CSC_NAME: "",
        },
        stdio: "pipe",
      });
    }).toThrow();
  });

  test("发布模式下缺少公证凭据时安全阻断并退出", () => {
    expect(() => {
      execSync("bash scripts/package/build-signed-macos.sh arm64", {
        cwd: rootDir,
        env: {
          ...process.env,
          REQUIRE_SIGNING: "true",
          APPLE_CERTIFICATE: "dummy_cert",
          APPLE_API_KEY: "",
          APPLE_ID: "",
        },
        stdio: "pipe",
      });
    }).toThrow();
  });

  // 签名钩子只给跑 TS 插件运行时的 Helper (Plugin) 换 entitlements（关掉库校验），主程序与其余 Helper 照 electron-builder 给的
  test("签名钩子只换插件 Helper 的 entitlements", async () => {
    const config = readFileSync(resolve(rootDir, "electron-builder.yml"), "utf8");
    expect(config).toMatch(/^\s+sign: scripts\/package\/mac-sign\.cjs$/m);
    const { withPluginEntitlements, PLUGIN_ENTITLEMENTS } = await import("../scripts/package/mac-sign.cjs") as {
      withPluginEntitlements(optionsForFile: (file: string) => object): (file: string) => { entitlements?: string; hardenedRuntime?: boolean };
      PLUGIN_ENTITLEMENTS: string;
    };
    const optionsForFile = withPluginEntitlements(() => ({ entitlements: "inherit.plist", hardenedRuntime: true }));
    const frameworks = "/out/FtAi Desktop.app/Contents/Frameworks";
    for (const file of [
      `${frameworks}/FtAi Desktop Helper (Plugin).app`,
      `${frameworks}/FtAi Desktop Helper (Plugin).app/Contents/MacOS/FtAi Desktop Helper (Plugin)`,
    ]) {
      expect(optionsForFile(file)).toEqual({ entitlements: PLUGIN_ENTITLEMENTS, hardenedRuntime: true });
    }
    for (const file of [
      "/out/FtAi Desktop.app",
      `${frameworks}/FtAi Desktop Helper.app`,
      `${frameworks}/FtAi Desktop Helper (Renderer).app`,
      "/out/FtAi Desktop.app/Contents/Resources/binaries/ftai-rust-host",
    ]) {
      expect(optionsForFile(file)).toEqual({ entitlements: "inherit.plist", hardenedRuntime: true });
    }
    const plist = readFileSync(PLUGIN_ENTITLEMENTS, "utf8");
    expect(plist).toContain("com.apple.security.cs.disable-library-validation");
    expect(plist).toContain("com.apple.security.cs.allow-jit");
    expect(readFileSync(resolve(rootDir, "resources/entitlements.mac.plist"), "utf8")).not.toContain("disable-library-validation");
  });

  test("普通资源不生成依赖 extended attributes 的通用代码签名", () => {
    const config = readFileSync(resolve(rootDir, "electron-builder.yml"), "utf8");
    const yamlPattern = config.match(/signIgnore:\s*"([^"]+)"/)?.[1];
    expect(yamlPattern).toBeTruthy();

    // YAML 双引号中的反斜杠会再转义一次，这里还原后验证实际传给 RegExp 的规则。
    const signIgnore = new RegExp(yamlPattern!.replaceAll("\\\\", "\\"));
    for (const resource of [
      "/Contents/Resources/app.asar",
      "/Contents/Resources/icon.icns",
      "/Contents/Resources/icons/tray-macos-template.png",
      "/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/MainMenu.nib",
      "/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/icudtl.dat",
      "/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/locale.pak",
      "/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/v8_context_snapshot.arm64.bin",
    ]) {
      expect(signIgnore.test(resource)).toBe(true);
    }

    for (const code of [
      "/Contents/MacOS/FtAi Desktop",
      "/Contents/Resources/binaries/ftai-browser-host",
      "/Contents/Resources/binaries/officecli",
      "/Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework",
      "/Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib",
      "/Contents/Frameworks/FtAi Desktop Helper.app",
    ]) {
      expect(signIgnore.test(code)).toBe(false);
    }
  });

  test("macOS 主包 CFBundleName 与 Helper 命名基准一致", () => {
    const config = readFileSync(resolve(rootDir, "electron-builder.yml"), "utf8");
    const productName = config.match(/^productName:\s*"?([^"\n]+?)"?\s*$/m)?.[1];
    const bundleName = config.match(/CFBundleName:\s*"([^"]+)"/)?.[1];
    const displayName = config.match(/CFBundleDisplayName:\s*"([^"]+)"/)?.[1];

    // Electron 43 在找不到 Electron Helper 时，会按 CFBundleName 回退查找
    // "<CFBundleName> Helper.app"；这里一旦写入展示名，打包后的应用会启动即崩溃。
    expect(productName).toBe(APP_INTERNAL_NAME);
    expect(bundleName).toBe(productName);
    expect(displayName).toBe(APP_DISPLAY_NAME);
  });
});
