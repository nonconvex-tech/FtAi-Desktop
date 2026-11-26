import { isAbsoluteFilePath } from './path-display'

export interface DroppedFileLike {
  name: string;
  path?: string;
}

/** 由 File 还原本机路径；非桌面环境返回 undefined。 */
export type FilePathResolver<T> = (file: T) => string | undefined;

/**
 * 从拖拽事件中的 File 对象解析本地绝对路径。
 * Electron ≥32 移除了非标准的 File.path，必须经 preload 注入的
 * webUtils.getPathForFile 还原；只有绝对路径才能安全交给主进程，
 * 相对路径或裸文件名一律返回空串，避免主进程 realpathSync 按 cwd 误命中同名文件。
 */
export function resolveDroppedFilePath<T extends DroppedFileLike>(
  file: T,
  resolvePath?: FilePathResolver<T>,
): string {
  let resolved: string | undefined;
  if (resolvePath) {
    try {
      resolved = resolvePath(file);
    } catch {
      // webUtils.getPathForFile 对异常对象会抛错；按“未解析到路径”处理，交给 invalid 提示。
      resolved = undefined;
    }
  }
  const candidate = resolved || file.path;
  return candidate && isAbsoluteFilePath(candidate) ? candidate : "";
}

/**
 * 从拖拽事件的文件列表提取可安全使用的绝对路径。
 * 路径解析器由调用方注入（桌面端传 lib/ipc 的 getPathForFile），便于在 node 环境直接测试接线。
 */
export function extractDroppedFilePaths<T extends DroppedFileLike>(
  files: ArrayLike<T> | null | undefined,
  resolvePath?: FilePathResolver<T>,
): string[] {
  const paths: string[] = [];
  if (!files || files.length === 0) return paths;
  for (let i = 0; i < files.length; i++) {
    const filePath = resolveDroppedFilePath(files[i], resolvePath);
    if (filePath) paths.push(filePath);
  }
  return paths;
}
