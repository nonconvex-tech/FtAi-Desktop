/** id 不能含冒号，避免 feature:a:b 与 feature:a 的子标识相互混淆。 */
export const validFeatureId = (id: string) => /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id)
export const featureKey = (id: string): `feature:${string}` => `feature:${id}`
export const featureCommandKey = (id: string, command: string): `feature:${string}` => `feature:${id}:${command}`
