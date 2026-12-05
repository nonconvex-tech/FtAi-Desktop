import pkg from "../package.json" with { type: "json" }

/**
 * 组件源码在 packages/design-system，经 link: 引用，它 import 的 react、Radix 等要统一从本目录的 node_modules 解析：
 * 只装 Storybook 时源码旁边没有 node_modules，找不到；装了主仓时向上会找到主仓那份 React，两份实例让 hook 报错。
 * 所以本包的运行时依赖全部 dedupe。组件新增依赖时，在本包的 dependencies 与主仓根 package.json 各声明一次（同版本）。
 * 类型检查一侧对应 tsconfig 的 paths。
 */
export const dedupe = Object.keys(pkg.dependencies).filter((name) => name !== "@ftai/design-system")
