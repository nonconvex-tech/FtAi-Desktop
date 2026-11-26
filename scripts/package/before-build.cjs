/**
 * electron-builder beforeBuild：返回 false 表示 node_modules 由外部处理，app.asar 里不放任何依赖。
 *
 * 主进程与 preload 已由 esbuild 整体打包（只有 electron 是外部模块），渲染进程与宿主都在宿主运行时里；
 * 不这样声明的话，electron-builder 会把根目录 package.json 的 dependencies（React、渲染组件等）收进 app.asar。
 * electron-builder 只在 npmRebuild 为 true 时调用本钩子。
 */
exports.default = async function beforeBuild() {
  return false;
};
