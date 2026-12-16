/** id 不能含冒号，避免 feature:a:b 与 feature:a 的子标识相互混淆。 */
export const validFeatureId = (id: string) => /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id)
/** 功能视图、设置页、快捷键等位置 ID：`feature:<功能 id>[:<命令 id>]`。 */
export type FeatureKey = `feature:${string}`
const FEATURE_KEY_PREFIX = 'feature:'
export const featureKey = (id: string): FeatureKey => `${FEATURE_KEY_PREFIX}${id}`
export const featureCommandKey = (id: string, command: string): FeatureKey => `${FEATURE_KEY_PREFIX}${id}:${command}`
export const isFeatureKey = (key: string): key is FeatureKey => key.startsWith(FEATURE_KEY_PREFIX)
/** 与 featureKey 成对：`feature:<id>` 还原成功能 id。 */
export const featureIdOf = (key: FeatureKey | string) => key.slice(FEATURE_KEY_PREFIX.length)
