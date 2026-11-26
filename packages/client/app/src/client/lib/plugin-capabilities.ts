/**
 * 插件声明的能力（package.json 的 `ftai.capabilities`，docs/rust-host/plugin-capabilities.md）在界面的读法。名字与宿主的
 * `ftai_ext::Capability` 一一对应；这里只决定显示，放行由宿主核对。
 */

/** 已知的能力，按详情页列出的顺序；危险的几项在最后。 */
export const KNOWN_CAPABILITIES = [
  "tools.intercept",
  "approval.observe",
  "prompt.rewrite",
  "llm.rewrite",
  "permissions.set",
  "credentials.shared",
  "web.routes",
  "sessions.history",
  "presets.register",
  "permissions.full-access",
  "approval.answer",
  "ftshare.token",
] as const;

export type KnownCapability = (typeof KNOWN_CAPABILITIES)[number];

/** 危险的能力：声明了还要用户按插件授权，在插件调用时问。 */
export const DANGEROUS_CAPABILITIES: ReadonlySet<string> = new Set(["permissions.full-access", "approval.answer", "ftshare.token"]);

/**
 * 当前用户名下的授权：FTShare 令牌这类随登录用户而变的能力，宿主按插件 × 用户记（授权带 `user`，trust.rs 的 `per_user`），
 * 只算给这位用户的；不带用户的照常。没登录时带用户的一条都不算。
 */
export function grantsForUser<T extends { user?: string }>(grants: readonly T[], user: string | undefined): T[] {
  return grants.filter((grant) => grant.user === undefined || grant.user === user);
}

/** 从这个契约版本起插件要声明用到的能力（同宿主的 `STRICT_CONTRACT`）。 */
const STRICT_CONTRACT: readonly [number, number, number] = [2, 3, 0];

/** 契约范围 `^X.Y.Z` 的下限是否不低于 2.3.0；写法不对时按不用声明。 */
function strict(contract: string | null | undefined): boolean {
  const match = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(contract ?? "");
  if (match === null) return false;
  const version = [Number(match[1]), Number(match[2]), Number(match[3])];
  for (let index = 0; index < 3; index += 1) {
    if (version[index]! !== STRICT_CONTRACT[index]!) return version[index]! > STRICT_CONTRACT[index]!;
  }
  return true;
}

/**
 * 一个版本声明的能力：契约 2.3.0 起按 `ftai.capabilities`（没写是空的），更早的不用声明，为 null（宿主当作全部声明了，界面标
 * 「未声明能力」）。用于市场上的版本与按包名安装前取到的发布信息；已装的插件由宿主直接给出。
 */
export function declaredCapabilities(
  contract: string | null | undefined,
  raw: readonly string[] | null | undefined,
): readonly string[] | null {
  return strict(contract) ? raw ?? [] : null;
}

/** 按已知的顺序排好；本版本不认识的放在最后、原样显示。 */
export function sortedCapabilities(capabilities: readonly string[]): string[] {
  const known = KNOWN_CAPABILITIES.filter((capability) => capabilities.includes(capability));
  return [...known, ...capabilities.filter((capability) => !(KNOWN_CAPABILITIES as readonly string[]).includes(capability))];
}

/** 能力的文案键（`capabilityCenter.tsPlugins.capabilities.items.<键>`）；不认识的没有。 */
export function capabilityMessageKey(capability: string): string | undefined {
  if (!(KNOWN_CAPABILITIES as readonly string[]).includes(capability)) return undefined;
  return capability.replace(/[.-](\w)/g, (_match, letter: string) => letter.toUpperCase());
}
