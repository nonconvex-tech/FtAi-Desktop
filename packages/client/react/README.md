# 共享 React 运行时

本包是启动图中的 `@ftai/client-react` 行，提供匹配的 React/ReactDOM 18.3.1、client、JSX 和开发 JSX 五个模块。应用和插件经 SDK 的 external 声明使用这份运行时；default 导出是持有本代资源的 Cordis 插件。

ReactDOM 18 的 `root.unmount()` 清理组件树，根容器和 document 上的原生事件委托仍供同代下一次挂载使用。提供方换代会产生另一套委托，因此本包在提供方撤销时额外释放它拥有的原生监听。应用和消费者先卸载，再撤销提供方，顺序由启动壳的依赖闭包保证。

`src/client/index.ts` 在创建根、hydration 和 Portal 前登记容器及 ownerDocument。`react-dom-events.ts` 仅在本包构建中把 ReactDOM 的 `addEventListener` / `removeEventListener` 调用转给 `dom-events.ts`；登记保留原 callback、capture 和 passive 参数，弱引用避免延长已移除容器的寿命。其他组件自己的 effect 清理仍由它们负责。

这是一份锁定版本的构建适配：保留原文件的 strict prologue 和 sourcemap；核对 ReactDOM 版本及开发/正式源文件的调用数量，结构变化时构建失败。页面的 EventTarget 方法、React 私有标记和加载器算法均不改动，SDK 使用者不增加调用。

升级 React 时先重新评审这份适配，不能只改版本或放宽数量断言。`tests/react-runtime-lifecycle.test.ts` 使用实际开发/正式产物覆盖连续十轮、StrictMode、Context、Portal 点击、多根、同容器重挂和监听所有权，并保留去掉构建适配的负例；完整应用还须走真实宿主的联合热替换。
