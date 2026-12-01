import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const rootDir = resolve(__dirname, "../..");

/**
 * 随主进程打包进 `dist-electron/artifact-stage/` 的只读产物舞台运行时文件（Slides + Document）。
 * 打包态（app.asar）不再依赖插件源码目录与 node_modules，由 `ftai-artifact://<id>/_stage/*` 固定白名单读取。
 */
export const ARTIFACT_STAGE_ENTRIES = [
  { dest: "stage.html", rel: "packages/plugins/artifacts/src/types/slides/runtime/stage.html" },
  { dest: "stage.js", rel: "packages/plugins/artifacts/src/types/slides/runtime/stage.js" },
  { dest: "print.html", rel: "packages/plugins/artifacts/src/types/slides/runtime/print.html" },
  { dest: "doc-view.html", rel: "packages/plugins/artifacts/src/types/document/runtime/doc-view.html" },
  { dest: "doc-view.js", rel: "packages/plugins/artifacts/src/types/document/runtime/doc-view.js" },
  { dest: "doc-print.html", rel: "packages/plugins/artifacts/src/types/document/runtime/doc-print.html" },
  { dest: "doc-themes.css", rel: "packages/plugins/artifacts/src/types/document/runtime/doc-themes.css" },
  { dest: "markdown-it.umd.min.js", rel: "node_modules/markdown-it/dist/browser/markdown-it.umd.min.js", allowParentNodeModules: true },
];

export const ARTIFACT_STAGE_FILES = ARTIFACT_STAGE_ENTRIES.map((item) => item.dest);

export function copyArtifactRuntime(
  outDir = resolve(rootDir, "dist-electron/artifact-stage"),
) {
  mkdirSync(outDir, { recursive: true });
  for (const entry of ARTIFACT_STAGE_ENTRIES) {
    const candidates = [resolve(rootDir, entry.rel)];
    if (entry.allowParentNodeModules) {
      candidates.push(resolve(rootDir, "..", entry.rel));
    }
    const sourcePath = candidates.find((p) => existsSync(p));
    if (!sourcePath) {
      throw new Error(`[ArtifactRuntime] 缺少舞台运行时文件: ${candidates[0]}`);
    }
    copyFileSync(sourcePath, join(outDir, entry.dest));
  }
}
