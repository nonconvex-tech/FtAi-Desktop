/**
 * 取插件安装规格里的包名。第三方插件只从私有源安装，规格只能是「包名」或「包名@版本」；
 * 地址、路径、git 等来源返回 undefined（白名单钩子也会拒绝它们，这里提前拦下，免得白跑一次 pnpm）。
 */
export function pluginPackageName(spec: string): string | undefined {
  return /^((?:@[a-z0-9][\w.~-]*\/)?[a-z0-9][\w.~-]*)(?:@[^\s:/@]+)?$/i.exec(spec.trim())?.[1];
}

/** 「包名@版本」里的精确版本（`1.2.3`、`1.2.3-beta.1`）；只写包名、写了范围或标签时为 undefined。 */
export function pluginSpecVersion(spec: string): string | undefined {
  const name = pluginPackageName(spec);
  if (!name) return undefined;
  const version = spec.trim().slice(name.length + 1);
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version) ? version : undefined;
}

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** 比较两个 semver 版本号：`candidate` 是否严格高于 `current`（解析失败时返回 false，避免误提示更新）。 */
export function isNewerVersion(candidate: string, current: string): boolean {
  const a = SEMVER_RE.exec(candidate.trim());
  const b = SEMVER_RE.exec(current.trim());
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i++) {
    const diff = Number(a[i]) - Number(b[i]);
    if (diff !== 0) return diff > 0;
  }
  const preA = a[4];
  const preB = b[4];
  if (preA === preB) return false;
  // 正式版高于同主次补丁号的预发布版
  if (preA === undefined) return true;
  if (preB === undefined) return false;
  const partsA = preA.split(".");
  const partsB = preB.split(".");
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i++) {
    const left = partsA[i];
    const right = partsB[i];
    if (left === undefined) return false;
    if (right === undefined) return true;
    if (left === right) continue;
    const numA = /^\d+$/.test(left);
    const numB = /^\d+$/.test(right);
    if (numA && numB) return Number(left) > Number(right);
    if (numA !== numB) return !numA;
    return left > right;
  }
  return false;
}
