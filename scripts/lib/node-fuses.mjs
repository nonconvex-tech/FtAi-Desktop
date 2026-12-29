/**
 * 打包时关掉主程序里的三项 Node 开关（Electron fuses）：别的程序不能借 FtAi 的签名与系统授权跑自己的脚本、挂调试器。
 *
 * 关掉之后主程序与各 Helper 都不能当 Node 用：`ELECTRON_RUN_AS_NODE`、`child_process.fork`、`--inspect`、`NODE_OPTIONS`、
 * `NODE_EXTRA_CA_CERTS` 都不起作用。要起 Node 进程用 `utilityProcess`，系统证书用 `NODE_USE_SYSTEM_CA`。
 * 开发版用的是 npm 上的 Electron，没有关。
 */
import { join } from "node:path";
import { FuseV1Options, FuseVersion, getCurrentFuseWire } from "@electron/fuses";

export const CLOSED_FUSES = ["RunAsNode", "EnableNodeCliInspectArguments", "EnableNodeOptionsEnvironmentVariable"];

/** 可执行文件里每项开关占一个字节。另有「Electron 已经拿掉这一项」，那时写了也不起作用。 */
const OFF = "0".charCodeAt(0);
const ON = "1".charCodeAt(0);

/** 读回可执行文件里的三项开关，有一项不在 `allowed` 里就抛错。 */
async function check(executable, allowed) {
  const wire = await getCurrentFuseWire(executable);
  const wrong = CLOSED_FUSES.filter((name) => !allowed.includes(wire[FuseV1Options[name]]));
  if (wrong.length > 0) throw new Error(`node-fuses: ${wrong.join(", ")} not closed in ${executable}`);
}

/**
 * electron-builder 的 afterPack 在复制完全部文件之后调用，随后才签名：改可执行文件会让原来的签名失效。
 * macOS 上先补一个临时签名，没有证书的包也能启动；有证书时随后照常整包重签。
 * @param {import("electron-builder").AfterPackContext} context
 */
export async function closeNodeFuses(context) {
  const { appOutDir, electronPlatformName, packager } = context;
  // 它在 afterPack 之后生效，会盖掉这里写的
  if (packager.config.electronFuses != null) throw new Error("node-fuses: remove electronFuses from the electron-builder config");
  const mac = electronPlatformName === "darwin";
  const executable = join(appOutDir, `${packager.appInfo.productFilename}${mac ? ".app" : ".exe"}`);
  await check(executable, [OFF, ON]);
  await packager.addElectronFuses(context, {
    version: FuseVersion.V1,
    resetAdHocDarwinSignature: mac,
    ...Object.fromEntries(CLOSED_FUSES.map((name) => [FuseV1Options[name], false])),
  });
  await verifyNodeFuses(executable);
}

/** 核对打好的包：三项都关着。`executable` 是主程序，macOS 上也可以给 `.app`。 */
export async function verifyNodeFuses(executable) {
  await check(executable, [OFF]);
}
