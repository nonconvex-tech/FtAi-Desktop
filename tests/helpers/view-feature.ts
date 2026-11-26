import type { FeatureDefinition, FeatureView } from '@ftai/plugin-sdk/features'

const Stub = () => null
/** 功能场景只提供正式 React 契约；注册表与资源所有权由各用例自己的实例持有。 */
export function featureMeta(id: string): Pick<FeatureDefinition, 'id' | 'name' | 'description'> {
  return { id, name: () => id, description: () => '' }
}
export function viewFeature(id: string, view: Partial<FeatureView> = {}): FeatureDefinition {
  return { ...featureMeta(id), view: { component: Stub, rail: { label: () => id, icon: Stub, activeIcon: Stub, order: 100 }, toolbar: { title: () => id }, ...view } }
}
