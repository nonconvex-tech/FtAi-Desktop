/**
 * 右栏状态的归属作用域（纯逻辑，便于测试）。
 *
 * 每个聊天会话各拥有独立的一套标签，互不串台；借用右栏的功能视图各自使用
 * 固定作用域，不随当前聊天变化。单独成文件是为了让测试不经 `@/` 别名直接运行。
 */
export type PanelScope =
  | { kind: "chat"; sessionId: string }
  | { kind: "feature"; id: string };

const CHAT_SCOPE_PREFIX = "chat:";

export function chatScopeKey(sessionId: string): string {
  return `${CHAT_SCOPE_PREFIX}${sessionId}`;
}

export function isChatScope(key: string): boolean {
  return key.startsWith(CHAT_SCOPE_PREFIX);
}

/** 作用域的所有者：聊天作用域是会话 id，功能作用域是键本身（与标签的 ownerId 同一口径）。 */
export function ownerOfScope(key: string): string {
  return isChatScope(key) ? key.slice(CHAT_SCOPE_PREFIX.length) : key;
}

/**
 * 功能视图借用右栏时的作用域键（用法见 FeatureView.sidePanel）。
 * 统一以 `feature:` 开头：功能（包括第三方开发的）的 id 怎么起，都不会与聊天、已安排等核心作用域撞键。
 */
export function featureScopeKey(featureId: string): string {
  return `feature:${featureId}`;
}

const LEGACY_FEATURE_SCOPE_SUFFIX = ":browser";

/** 作用域的稳定标识，用于持久化分片与外部（如右栏开闭偏好）按作用域记忆。 */
export function sidePanelScopeKey(scope: PanelScope): string {
  if (scope.kind === "feature") return featureScopeKey(scope.id);
  return chatScopeKey(scope.sessionId);
}

/**
 * 持久化键的向后兼容；返回 null 表示该键已废弃，恢复时丢弃。
 *
 * - 引入作用域之前键是裸的 sessionId（genId 生成，不含冒号），补成 `chat:`，老用户的既有标签不会因改造丢失。
 * - 功能右栏的 `feature:<id>` 原样保留；功能已从清单移除时读不出来。
 *   统一前功能右栏存在 `<id>:browser` 下（如自选的 `watchlist:browser`），迁到新键，标签不丢。
 * - 其余带前缀的键属于已废弃的作用域（如旧版自选详情右栏 `watchlist:home`、AIQA 迁为功能前的
 *   `aiqa:home`），丢弃。
 */
export function normalizeScopeKey(rawKey: string): string | null {
  if (isChatScope(rawKey) || rawKey.startsWith("feature:")) return rawKey;
  if (rawKey.endsWith(LEGACY_FEATURE_SCOPE_SUFFIX)) {
    return featureScopeKey(rawKey.slice(0, -LEGACY_FEATURE_SCOPE_SUFFIX.length));
  }
  return rawKey.includes(":") ? null : chatScopeKey(rawKey);
}
