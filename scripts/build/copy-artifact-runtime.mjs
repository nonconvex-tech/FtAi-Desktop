import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const rootDir = resolve(__dirname, "../..");

/**
 * 随主进程打包进 `dist-electron/artifact-stage/` 的只读 Slides 舞台运行时文件。
 * 打包态（app.asar）不再依赖插件源码目录，由 `ftai-artifact://<id>/_stage/*` 固定白名单读取。
 */
export const ARTIFACT_STAGE_FILES = [
  "stage.html",
  "stage.js",
  "print.html",
];

export function copyArtifactRuntime(
  outDir = resolve(rootDir, "dist-electron/artifact-stage"),
) {
  const sourceDir = resolve(rootDir, "packages/plugins/artifacts/src/types/slides/runtime");
  mkdirSync(outDir, { recursive: true });
  for (const file of ARTIFACT_STAGE_FILES) {
    const sourcePath = join(sourceDir, file);
    if (!existsSync(sourcePath)) {
      throw new Error(`[ArtifactRuntime] 缺少舞台运行时文件: ${sourcePath}`);
    }
    copyFileSync(sourcePath, join(outDir, file));
  }
}
