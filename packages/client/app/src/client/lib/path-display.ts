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

/**
 * 把协议/工具返回的路径转换为稳定展示路径。原始路径继续供文件操作使用，
 * UI 一律使用本函数的结果，确保不会因为 cwd 丢失而回退显示绝对路径。
 */
export function displayFilePath(path: string, options: DisplayPathOptions = {}): string {
  const normalized = trimTrailingSlash(normalizeSlashes(path.trim()));
  if (!normalized) return normalized;
  if (!isAbsoluteFilePath(normalized)) return normalized.replace(/^\.\//, "");

  const roots = [options.repoRoot, options.cwd]
    .filter((root): root is string => Boolean(root?.trim()))
    .map((root) => trimTrailingSlash(normalizeSlashes(root)));
  for (const root of roots) {
    const comparableRoot = comparablePath(root);
    const comparableTarget = comparablePath(normalized);
    if (comparableTarget === comparableRoot || comparableTarget.startsWith(`${comparableRoot}/`)) {
      return normalized.slice(root.length).replace(/^\/+/, "") || ".";
    }
  }

  for (const root of roots) {
    const relative = relativePath(root, normalized);
    if (relative) return relative;
  }

  const name = normalized.split("/").filter(Boolean).pop() || normalized;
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
  const target = comparablePath(path);
  const roots = [options.repoRoot, options.cwd].filter(
    (root): root is string => Boolean(root?.trim()),
  );
  if (!roots.length) return true;
  return !roots.some((root) => {
    const comparableRoot = comparablePath(root);
    return target === comparableRoot || target.startsWith(`${comparableRoot}/`);
  });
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
