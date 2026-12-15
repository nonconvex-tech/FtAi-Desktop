import { expect, it } from "vitest";
import { cliInstall, devInstall, packagedInstall } from "../scripts/lib/host-install.mjs";

it("只有打包的桌面端标记为开源发行版，开发和 CLI 不参与统计", () => {
  expect(packagedInstall({ platform: "darwin", executable: "FtAi Desktop", version: "1.2.3" }).edition).toBe("oss");
  expect(devInstall(process.cwd(), "electron", "win32", () => false)).not.toHaveProperty("edition");
  expect(cliInstall("1.2.3")).not.toHaveProperty("edition");
});
