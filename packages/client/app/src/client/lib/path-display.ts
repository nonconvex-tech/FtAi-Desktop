function normalizeSlashes(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
}

function trimTrailingSlash(path: string): string {
  if (path === "/" || /^[A-Za-z]:\/$/.test(path)) return path;
  return path.replace(/\/+$/, "");
}

export function isAbsoluteFilePath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);
}

/**
 * 规范化绝对路径（POSIX、Windows 盘符、UNC），统一为 '/' 分隔；非绝对路径返回 null。
 * `.` 与 `..` 按路径语义折叠，越过根时停在根上，与 path.resolve 一致。
 */
export function normalizeAbsolutePath(path: string): string | null {
  const slashed = path.replace(/\\/g, "/");
  const prefix = /^(?:[A-Za-z]:\/|\/+)/.exec(slashed)?.[0];
  if (!prefix) return null;
  const parts: string[] = [];
  for (const part of slashed.slice(prefix.length).split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return prefix + parts.join("/");
}

/**
 * 判断两种写法是否指向同一个文件的键：折叠 `.`、`..` 与重复分隔符；Windows 盘符与 UNC 路径另外不分大小写和斜杠方向。
 * 认错会把内容写进别的文件，所以只合并确定等价的写法：POSIX 路径里的反斜杠是文件名的一部分，大小写也照原样。
 * 符号链接等写法看不出来，由宿主写入时的哈希校验兜底。
 */
export function filePathKey(path: string): string {
  const windows = /^(?:[A-Za-z]:[\\/]|[\\/]{2})/.test(path);
  if (!windows && path.includes("\\")) return path;
  const normalized = normalizeAbsolutePath(path) ?? path;
  return windows ? normalized.toLowerCase() : normalized;
}

function comparablePath(path: string): string {
  const normalized = trimTrailingSlash(normalizeSlashes(path));
  return /^[A-Za-z]:\//.test(normalized) ? normalized.toLowerCase() : normalized;
}

function pathSegments(path: string): string[] {
  return trimTrailingSlash(normalizeSlashes(path)).split("/").filter(Boolean);
}

function relativePath(from: string, to: string): string | undefined {
  const normalizedFrom = trimTrailingSlash(normalizeSlashes(from));
  const normalizedTo = trimTrailingSlash(normalizeSlashes(to));
  const fromDrive = normalizedFrom.match(/^([A-Za-z]):\//)?.[1]?.toLowerCase();
  const toDrive = normalizedTo.match(/^([A-Za-z]):\//)?.[1]?.toLowerCase();
  if (fromDrive !== toDrive) return undefined;

  const fromParts = pathSegments(normalizedFrom);
  const toParts = pathSegments(normalizedTo);
  const caseInsensitive = fromDrive !== undefined;
  let shared = 0;
  while (shared < fromParts.length && shared < toParts.length) {
    const left = caseInsensitive ? fromParts[shared]?.toLowerCase() : fromParts[shared];
    const right = caseInsensitive ? toParts[shared]?.toLowerCase() : toParts[shared];
    if (left !== right) break;
    shared += 1;
  }
  return [...Array(fromParts.length - shared).fill(".."), ...toParts.slice(shared)].join("/") || ".";
}

export interface DisplayPathOptions {
  cwd?: string;
  repoRoot?: string;
  /** 根目录都不可用时使用的安全标签；不会回退泄露绝对路径。 */
  externalLabel?: string;
}

export interface WorkspaceDisplayPathOptions {
  cwd?: string;
  homeDir?: string;
}

function pathWithinRoot(path: string, root: string): boolean {
  const target = comparablePath(path);
  const comparableRoot = comparablePath(root);
  return target === comparableRoot || target.startsWith(`${comparableRoot}/`);
}

/** 参与相对化与越界判断的根目录：仓库根与 cwd 中非空的那些。 */
function usableRoots(options: DisplayPathOptions): string[] {
  return [options.repoRoot, options.cwd].filter((root): root is string => Boolean(root?.trim()));
}

function pathFromRoot(path: string, root: string): string {
  const normalizedPath = trimTrailingSlash(normalizeSlashes(path));
  const normalizedRoot = trimTrailingSlash(normalizeSlashes(root));
  return normalizedPath.slice(normalizedRoot.length).replace(/^\/+/, "") || ".";
}

/**
 * 文件位置提示优先展示项目根目录相对路径；项目外但位于用户目录内时从 `~` 开始。
 * 原始路径仍由调用方用于文件操作，展示层不会改写持久化身份。
 */
export function displayWorkspaceFilePath(
  path: string,
  options: WorkspaceDisplayPathOptions = {},
): string {
  const normalized = trimTrailingSlash(normalizeSlashes(path.trim()));
  if (!normalized || !isAbsoluteFilePath(normalized)) return normalized.replace(/^\.\//, "");

  const cwd = options.cwd?.trim();
  if (cwd && pathWithinRoot(normalized, cwd)) return pathFromRoot(normalized, cwd);

  const home = options.homeDir?.trim();
  if (home && pathWithinRoot(normalized, home)) {
    const homeRelativePath = pathFromRoot(normalized, home);
    return homeRelativePath === "." ? "~" : `~/${homeRelativePath}`;
  }

  return normalized;
}

export interface PathCrumb {
  label: string;
  path: string;
}

/**
 * 绝对路径逐级拆开，每级带自己的完整路径；主目录里的从 `~` 开始。路径可能是别的机器上的，按它自己的写法（POSIX、盘符、UNC）
 * 拆，不看本机系统。
 */
export function pathCrumbs(path: string, home?: string | null): PathCrumb[] {
  const windows = /^(?:[A-Za-z]:|\\\\)/.test(path),
    separator = windows ? "\\" : "/";
  const inHome = !!home && pathWithinRoot(path, home);
  const root = inHome
    ? path.slice(0, home.length)
    : (/^(?:[A-Za-z]:\\?|\\\\[^\\]+\\[^\\]+|\/)/.exec(path)?.[0] ?? "");
  const crumbs: PathCrumb[] = [{ label: inHome ? "~" : root, path: root }];
  let current = root;
  for (const name of path.slice(root.length).split(separator).filter(Boolean)) {
    current = current.endsWith(separator) ? current + name : current + separator + name;
    crumbs.push({ label: name, path: current });
  }
  return crumbs;
}

/**
 * 把协议/工具返回的路径转换为稳定展示路径。原始路径继续供文件操作使用，
 * UI 一律使用本函数的结果，确保不会因为 cwd 丢失而回退显示绝对路径。
 */
export function displayFilePath(path: string, options: DisplayPathOptions = {}): string {
  const normalized = trimTrailingSlash(normalizeSlashes(path.trim()));
  if (!normalized) return normalized;
  if (!isAbsoluteFilePath(normalized)) return normalized.replace(/^\.\//, "");

  const roots = usableRoots(options);
  for (const root of roots) {
    if (pathWithinRoot(normalized, root)) return pathFromRoot(normalized, root);
  }

  for (const root of roots) {
    const relative = relativePath(root, normalized);
    if (relative) return relative;
  }

  const name = displayFileName(normalized);
  return options.externalLabel ? `${options.externalLabel}/${name}` : name;
}

function resolveRelativeAgainstRoot(root: string, path: string): string {
  const normalizedRoot = trimTrailingSlash(normalizeSlashes(root));
  const normalizedPath = normalizeSlashes(path);
  const prefix = normalizedRoot.startsWith("/")
    ? "/"
    : normalizedRoot.match(/^[A-Za-z]:\//)?.[0] ?? "";
  const rootWithoutPrefix = prefix ? normalizedRoot.slice(prefix.length) : normalizedRoot;
  const segments = rootWithoutPrefix.split("/").filter(Boolean);
  for (const segment of normalizedPath.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  return `${prefix}${segments.join("/")}` || prefix || ".";
}

/** 工作区外文件在审计视图中保留绝对位置；相对越界路径按 cwd 解析。 */
export function displayExternalFilePath(path: string, cwd?: string): string {
  const normalized = trimTrailingSlash(normalizeSlashes(path.trim()));
  if (!normalized || isAbsoluteFilePath(normalized) || !cwd) return normalized;
  return resolveRelativeAgainstRoot(cwd, normalized);
}

export function isFilePathOutsideRoots(path: string, options: DisplayPathOptions = {}): boolean {
  if (!isAbsoluteFilePath(path)) return path.replace(/\\/g, "/").startsWith("../");
  const roots = usableRoots(options);
  return !roots.some((root) => pathWithinRoot(path, root));
}

export function displayFileName(path: string): string {
  const normalized = trimTrailingSlash(normalizeSlashes(path));
  return normalized.split("/").filter(Boolean).pop() || normalized;
}

export function displayDirectoryName(path: string): string {
  const normalized = trimTrailingSlash(normalizeSlashes(path));
  const parts = normalized.split("/");
  parts.pop();
  return parts.join("/");
}
