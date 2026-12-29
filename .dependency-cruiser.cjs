/**
 * 依赖门禁（pnpm check:deps）：渲染进程分层，以及主进程、宿主、一方插件之间的依赖方向。
 *
 * 渲染进程分层自下而上：基础（lib/types/i18n/prompts）→ 服务（services，唯一做 IO 的层）→ 状态（stores）
 * → 组合（composables）→ 视图（components/dev/main-react.tsx），只允许向下依赖。
 * 分层规则对仅类型的 import 同样生效（类型定义跟着下沉），循环检测只看运行时依赖。
 * 功能都在一方插件里，核心只读功能注册表（见下面一方插件的规则）。
 * 文中的层目录都相对渲染进程源码 packages/client/app/src/client/。
 * 主进程与渲染进程之间的边界由 pnpm typecheck 按编译器文件清单校验，不在这里重复。
 *
 * 主进程只承担系统职责（窗口、托盘、菜单、更新、内置浏览器、宿主的生命周期等），业务能力归宿主。起子进程、开网络连接是"把业务做进主进程"最常见的入口，
 * 因此只允许出现在下面列出的系统模块里。
 *
 * 带两半的包（packages/client/<名>、packages/plugins/<id>、插件模板 packages/plugin-sdk/template）：
 * 宿主一半在 src/，界面一半在 src/client/。
 * 一方插件只由 Rust 宿主随应用分发的清单组合（apps/rust-host/crates/host/src/lib.rs），代码里谁都不 import 它的运行时代码；仅类型引用它公开的服务、事件与 remote 契约可以。
 * 一方插件的边界类型（@ftai/plugin-<id>/types）按 tsconfig.json 的 paths 解析到源码；其余跨包引用在已构建时解析到对方的 lib/，
 * 全新检出时解析不到、只剩包名，下面的路径两种都要匹配。
 */

/** 渲染进程、主进程与两者共用代码的源码目录（正则前缀） */
const RENDERER = "^packages/client/app/src/client/";
const ELECTRON = "^apps/electron/";
const SHARED = "^packages/shared/";

/** 带两半的包的源码目录 */
const TWO_HALF_PACKAGE = "^packages/(client/[^/]+|plugins/[^/]+|plugin-sdk/template)/src/";
/** 界面一半，在浏览器里运行；捕获组为包相对 packages/ 的路径（如 plugins/guardian） */
const CLIENT_HALF = "^packages/(client/[^/]+|plugins/[^/]+|plugin-sdk/template)/src/client/";
/** 一方插件：源码、构建产物或（全新检出时解析不到的）包名；SDK、一方插件的内部接口与契约核对规则这三个包不是插件 */
const PLUGINS = ["^packages/plugins/", "^@ftai/plugin-"];
const NOT_PLUGINS = "^@ftai/plugin-(sdk|sdk-internal|contract)(/|$)";

/** 某一层的目录 */
const layer = (dirs) => `${RENDERER}(${dirs})/`;
/** 只依赖基础层的目录 */
const FOUNDATION = layer("lib|types|i18n|prompts");
/** 允许直接引用 IPC 契约对象与远端 client 的位置：服务层，加上服务层自身也要用的日志/上报/平台基础设施 */
const IO_ALLOWED = [layer("services"), `${RENDERER}lib/(logger|sentry|platform)\\.ts$`];
/** 不算 IO 的 IPC 公共模块：契约原语、结果信封与错误、bridge 类型 */
const IPC_CONTRACTS = `${SHARED}ipc/`;
const IPC_PRIMITIVES = `${SHARED}ipc/(contract|result|bridge)\\.ts$`;
/** 渲染进程到 Rust 宿主的连接 */
const REMOTE_CLIENTS = `${RENDERER}services/rust/rust-client\\.ts$`;
/** 主进程里允许起子进程或直接开网络连接的系统模块 */
const MAIN_SYSTEM_PROCESS_IO = [
  `${ELECTRON}main/host/`, // 拉起并连接宿主
  `${ELECTRON}main/updater/`, // 安装更新
  `${ELECTRON}main/lifeline/feedback\\.ts$`, // 引擎与登录都不可用时提交反馈
  `${ELECTRON}main/network-cost-manager\\.ts$`, // 读取系统网络计费状态
  `${ELECTRON}main/ipc/launcher\\.ipc\\.ts$`, // 用外部应用打开
  `${ELECTRON}main/browser/`, // 内置浏览器的本地服务探测与 Chrome 扩展宿主
];

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "no-retired-vue-client",
      comment: "活动客户端只使用共享React行；Vue、Pinia及SFC不能重新进入应用、SDK或一方插件。",
      severity: "error",
      from: { path: [CLIENT_HALF, "^packages/plugin-sdk(?:-internal)?/src/"] },
      to: { path: ["\\.vue$", "(^|node_modules/)(vue(?:-i18n)?|@vue/[^/]+|pinia|reka-ui|@vueuse/[^/]+|@tabler/icons-vue|@ftai/client-vue)(/|$)"] },
    },
    {
      name: "no-circular-at-runtime",
      comment:
        "运行时循环依赖会让模块初始化顺序取决于谁先被 import，仅类型的环不影响运行时，不计入。",
      severity: "error",
      from: { path: [RENDERER, ELECTRON, SHARED, TWO_HALF_PACKAGE] },
      to: { circular: true, viaOnly: { dependencyTypesNot: ["type-only"] } },
    },
    {
      name: "foundation-depends-on-foundation",
      comment: "lib/types/i18n/prompts 是纯基础层，不得依赖服务、状态、组合或视图层。",
      severity: "error",
      from: { path: FOUNDATION },
      to: { path: layer("services|stores|composables|components|dev") },
    },
    {
      name: "services-below-stores",
      comment: "服务层只做 IO 与数据转换，不读写 store，也不依赖组合或视图层；需要编排 store 的逻辑放 stores。",
      severity: "error",
      from: { path: layer("services") },
      to: { path: layer("stores|composables|components|dev") },
    },
    {
      name: "stores-below-composables",
      comment: "store 不依赖 composables 与组件；被 store 用到的逻辑下沉到 lib 或 store 自身。",
      severity: "error",
      from: { path: layer("stores") },
      to: { path: layer("composables|components|dev") },
    },
    {
      name: "composables-below-components",
      severity: "error",
      from: { path: layer("composables") },
      to: { path: layer("components|dev") },
    },
    {
      name: "io-only-in-services",
      comment:
        "IPC 契约对象与远端 client 只在服务层运行时引用；其他层经 service 访问，只允许引用其中的类型。" +
        "到 Rust 宿主的连接只由 services/rust/rust-client.ts 持有。",
      severity: "error",
      from: { path: RENDERER, pathNot: IO_ALLOWED },
      to: {
        path: [IPC_CONTRACTS, REMOTE_CLIENTS],
        pathNot: IPC_PRIMITIVES,
        dependencyTypesNot: ["type-only"],
      },
    },
    {
      name: "services-skip-barrel",
      comment: "services/index.ts 只给服务层以外的调用方用；服务之间直接引用具体模块，否则出口文件会把所有服务连成环。",
      severity: "error",
      from: { path: layer("services") },
      to: { path: `${RENDERER}services/index\\.ts$` },
    },
    {
      name: "main-process-system-io-only",
      comment:
        "主进程不承载业务：执行 git 等外部命令、起本地 HTTP 服务、发网络请求这类能力放宿主插件，" +
        "渲染进程经 service 调用。只有 MAIN_SYSTEM_PROCESS_IO 列出的系统模块可以直接起子进程或开网络连接。",
      severity: "error",
      from: { path: ELECTRON, pathNot: MAIN_SYSTEM_PROCESS_IO },
      to: { dependencyTypes: ["core"], path: "^(node:)?(child_process|http|https|http2|net)$" },
    },
    {
      name: "shared-without-node-core",
      comment: "packages/shared 同时被主进程、渲染进程与浏览器扩展引用，不得依赖 Node 内建模块。",
      severity: "error",
      from: { path: SHARED },
      to: { dependencyTypes: ["core"] },
    },
    {
      name: "shared-without-ui-runtime",
      comment: "同上，packages/shared 也不得依赖 React、Zustand、Vue 或 Electron。",
      severity: "error",
      from: { path: SHARED },
      to: { path: "node_modules/((@ftai/client-react|react|react-dom|zustand|vue|@vue|electron)(/|$))" },
    },
    {
      name: "plugins-isolated",
      comment:
        "一方插件之间不引用运行时代码，经宿主上挂载的服务协作（inject）；两个插件都要用的东西做成服务。" +
        "仅类型引用对方包的公开入口可以：服务、事件与 remote 的声明就是插件契约。",
      severity: "error",
      from: { path: "^packages/plugins/([^/]+)/" },
      to: {
        path: PLUGINS,
        pathNot: ["^packages/plugins/$1/", "^@ftai/plugin-$1(/|$)", NOT_PLUGINS],
        dependencyTypesNot: ["type-only"],
      },
    },
    {
      name: "plugins-only-via-host-manifest",
      comment:
        "一方插件只由 Rust 宿主随应用分发的清单组合：主进程、渲染进程与共用代码都不 import 插件的运行时代码，" +
        "删掉清单里的一行就能把插件整体移出应用。渲染进程可以仅类型引用插件的 remote 契约，" +
        "命名空间由插件自己的界面一半挂载，服务层等它挂上再调用。",
      severity: "error",
      from: { pathNot: "^packages/plugins/" },
      to: { path: PLUGINS, pathNot: NOT_PLUGINS, dependencyTypesNot: ["type-only"] },
    },
    {
      name: "client-half-without-host-runtime",
      comment:
        "界面一半在浏览器里运行，只能引用本包宿主一半的类型（两半之间的 Typert 契约），" +
        "运行时调用经 ctx.remote 走宿主连接。",
      severity: "error",
      from: { path: CLIENT_HALF },
      to: { path: "^packages/$1/src/", pathNot: "^packages/$1/src/client/", dependencyTypesNot: ["type-only"] },
    },
    {
      name: "plugin-client-via-public-api",
      comment:
        "插件的界面一半只经 @ftai/plugin-sdk/app（一方插件另有 @ftai/plugin-sdk-internal/app）使用应用的组件与接口" +
        "（构建时改写为请求 @ftai/client-app 这一行）。不引用应用的源码、产物或包名，仅类型也不行：应用内部的类型不是插件契约。",
      severity: "error",
      from: { path: "^packages/(plugins/[^/]+|plugin-sdk/template)/src/client/" },
      to: { path: ["^packages/client/app/", "^@ftai/client-app(/|$)"] },
    },
    {
      name: "plugin-sdk-standalone",
      comment:
        "插件 SDK 发给第三方，只依赖公开的包（React、Vite、Cordis 等），不引用应用内部的包与源码。" +
        "插槽类型在 SDK 里定义，应用反过来引用它。插件后端的接口 @ftai/plugin-host-api 随 SDK 一起发布，" +
        "由 ./host 转出（单独成包是为了插件运行时只带这一层）。",
      severity: "error",
      from: { path: "^packages/plugin-sdk/src/" },
      to: {
        path: ["^(apps|packages)/", "^@ftai/"],
        pathNot: ["^packages/plugin-sdk/", "^@ftai/plugin-sdk(/|$)", "^packages/plugin-host-api/", "^@ftai/plugin-host-api(/|$)"],
      },
    },
    {
      name: "plugin-sdk-internal-standalone",
      comment:
        "一方插件专用接口与 SDK 同为声明包，只依赖 React 的公开类型，不引用应用与其他包的源码；用到的应用概念在这里给出最小形状。" +
        "宿主一半的内部接口（./host）由扩展点表生成，载荷类型引用插件后端的公开接口 @ftai/plugin-host-api（随 SDK 发布的公开包）。",
      severity: "error",
      from: { path: "^packages/plugin-sdk-internal/src/" },
      to: {
        path: ["^(apps|packages)/", "^@ftai/"],
        pathNot: ["^packages/plugin-sdk-internal/", "^packages/plugin-host-api/", "^@ftai/plugin-host-api(/|$)"],
      },
    },
    {
      name: "plugin-host-api-standalone",
      comment: "插件后端的接口随 SDK 发给第三方，并由插件运行时带进插件进程：只依赖 cordis，不引用其他包。",
      severity: "error",
      from: { path: "^packages/plugin-host-api/src/" },
      to: { path: ["^(apps|packages)/", "^@ftai/"], pathNot: ["^packages/plugin-host-api/"] },
    },
    {
      name: "host-side-without-ui",
      comment:
        "各包的宿主一半在 TS 插件进程（Node）里运行：不引用任何界面一半、渲染进程或主进程源码，" +
        "也不依赖 React、Zustand、Vue 与 Electron。",
      severity: "error",
      from: { path: TWO_HALF_PACKAGE, pathNot: CLIENT_HALF },
      to: { path: [CLIENT_HALF, ELECTRON, "node_modules/((@ftai/client-react|react|react-dom|zustand|vue|@vue|electron)(/|$))"] },
    },
  ],
  options: {
    doNotFollow: { path: ["node_modules"] },
    // 不排除 .d.ts：包的 exports 多把 types 条件写在最前，跨包引用常解析到对方的声明文件，排除它们会让这些依赖整个消失
    tsConfig: { fileName: "tsconfig.json" },
    // 需要看到仅类型的 import：分层规则对它们同样生效，循环检测再按 type-only 排除
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default", "types"],
      // React 视图也必须进入同一份依赖图，不能因解析不到 TSX 漏掉边界检查。
      extensions: [".ts", ".tsx", ".js", ".mjs", ".json"],
    },
    reporterOptions: { text: { highlightFocused: true } },
  },
};
