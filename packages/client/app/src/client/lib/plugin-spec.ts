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
