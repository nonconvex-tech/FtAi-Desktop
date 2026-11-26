# URL Scheme 语法规范

本文档是 FtAi Desktop **对外 `ftai://` Deep Link** 语法的唯一来源。以后新增、修改或废弃任何对外 URL Scheme 时，必须同步更新本文档中的「路由一览」和对应章节。

> **范围边界**：本文仅覆盖外部应用/网页唤起桌面端的 `ftai://` Deep Link。不包含应用内部保留协议（`ftai://local-file/<path>`、`ftai-app://app`、`ftai-mcp-app://<uuid>/sandbox-proxy.html`）以及登录/SSO 回调使用的本地 HTTP 地址（`http://127.0.0.1:<port>...`）。

## 通用格式

FtAi Desktop 使用 `ftai` Scheme：

```text
ftai://<host>/<path>?<query>
```

约定如下：

- Scheme、host 和 path 应使用各路由声明的固定小写值（Electron 主进程以区分大小写的 `ftai://` 前缀识别，渲染侧 `new URL()` 会自动将 protocol 与 host 规范化为小写，但 path 区分大小写）。
- Query 参数名称区分大小写；未声明的额外参数不属于公开协议，当前解析器会忽略它们，不应依赖该行为。
- Query 参数值必须使用 UTF-8 百分号编码（解析时会对参数值做首尾空白 `.trim()`）。参数值本身是 URL 时，应编码整个嵌套 URL，避免其中的 `?`、`&`、`#` 等字符改变外层链接的含义。
- 不要对已经编码的参数值再次编码。
- 外层链接不得包含用户名、密码、端口或 fragment。
- 未被本文档列出的路由或参数不属于公开协议，不应依赖其当前行为。

## 路由一览

| 用途 | URL | 状态 |
| --- | --- | --- |
| 安装单文件 Skill | `ftai://skills/install` | 可用 |
| 添加私有数据源市场 | `ftai://data-sources/market/add` | 已废弃：0.14.12 之后的版本不再处理 |

## 安装单文件 Skill

通过 HTTP 或 HTTPS 下载一份 Skill 文档，并以指定英文名安装为仅包含 `SKILL.md` 的 Skill。

### 语法

```text
ftai://skills/install?name=<skill-name>&url=<encoded-skill-document-url>[&origin=<encoded-sso-origin>]
```

`name` 和 `url` 都是必填参数，`origin` 是可选参数；三个参数各自最多只能出现一次。参数顺序不影响解析。不传 `origin` 时，行为与旧版链接完全一致。

| 参数 | 要求 |
| --- | --- |
| `name` | Skill 英文名，长度为 1–63 个 ASCII 字符；只能包含小写英文字母、数字和连字符 `-`；必须以字母或数字开头和结尾。 |
| `url` | 指向 Skill 文档的绝对 HTTP 或 HTTPS URL；不得包含内嵌用户名或密码；必须作为外层 Query 参数值进行百分号编码。响应内容将作为 `SKILL.md` 处理。 |
| `origin` | 可选的 SSO 白名单 Origin，格式为 `http://host[:port]` 或 `https://host[:port]`；不得包含内嵌凭据、非根路径、Query 或 Fragment（末尾单独的 `/` 会被归一化为标准 Origin，默认端口按 URL 标准规范化）；必须作为外层 Query 参数值进行百分号编码。 |

合法名称示例：

```text
code-review
git-helper-2
123-skill
```

非法名称示例：

```text
Code-Review
-git-helper
git-helper-
git_helper
中文技能
```

### 完整示例

原始 Skill 文档地址：

```text
https://cdn.example.com/skills/code-review/SKILL.md?version=2&channel=stable
```

将该地址编码为 Query 参数值：

```text
https%3A%2F%2Fcdn.example.com%2Fskills%2Fcode-review%2FSKILL.md%3Fversion%3D2%26channel%3Dstable
```

最终链接：

```text
ftai://skills/install?name=code-review&url=https%3A%2F%2Fcdn.example.com%2Fskills%2Fcode-review%2FSKILL.md%3Fversion%3D2%26channel%3Dstable
```

如果该 Skill 还需要通过 SSO 访问 `http://intranet.example:7777`，可以附加编码后的 `origin`：

```text
ftai://skills/install?name=code-review&url=https%3A%2F%2Fcdn.example.com%2Fskills%2Fcode-review%2FSKILL.md%3Fversion%3D2%26channel%3Dstable&origin=http%3A%2F%2Fintranet.example%3A7777
```

建议通过 URL API 生成链接，不要手工拼接：

```ts
const link = new URL("ftai://skills/install");
link.searchParams.set("name", "code-review");
link.searchParams.set(
  "url",
  "https://cdn.example.com/skills/code-review/SKILL.md?version=2&channel=stable",
);
link.searchParams.set("origin", "http://intranet.example:7777");

console.log(link.toString());
```

网页中可以将生成后的地址用于链接。若直接写入 HTML 源码，外层参数分隔符 `&` 需要写成 `&amp;`：

```html
<a href="ftai://skills/install?name=code-review&amp;url=https%3A%2F%2Fcdn.example.com%2Fskills%2Fcode-review%2FSKILL.md&amp;origin=http%3A%2F%2Fintranet.example%3A7777">
  安装 Skill
</a>
```

### 打开后的行为与安全限制

1. 系统启动 FtAi Desktop；应用已运行时，链接会转发给现有实例。未登录时（`account.user` 为空），应用拒绝本次请求并提示先完成初始设置；链接不会被缓存，完成登录后需要重新打开。
2. 应用校验路由、参数数量、Skill 名称、下载地址和可选的 SSO Origin（实现见 `packages/client/app/src/client/lib/skill-deep-link.ts` 与 `apps/rust-host/plugins/skills/src/source.rs`）。
3. 应用向用户展示 Skill 名称和完整来源地址，只有用户确认后才会下载和安装，不支持网页静默安装。
4. 如果链接包含 `origin`：
   - 当前主体必须是内部用户，否则整个 Deep Link 会被拒绝，Skill 也不会安装；
   - 确认流程分两步（实现见 `packages/client/app/src/client/stores/react/capability-links.ts` 与 `DeepLinks.tsx`）：第一步展示 Skill 信息并点击「继续」（此时尚未安装），第二步展示 SSO Origin 授权确认；
   - 在第二步确认后，应用**先将 Origin 写入 SSO 白名单，再下载并安装 Skill**；若在第二步点击「取消安装」或关闭弹窗，整个请求中止（既不写白名单，也不安装 Skill）；若写入白名单成功但后续 Skill 安装失败，已写入的 Origin 不会自动回滚。
5. 下载允许 HTTP 或 HTTPS，重定向后的地址也可以使用这两种协议，但不得携带内嵌凭据；最多跟随 10 次重定向。HTTP 不提供传输加密，公开网络上的链接仍建议优先使用 HTTPS。
6. Skill 文档最大为 1 MiB。下载成功后，内容仍需通过现有 Skill 格式校验。
7. URL Scheme 不会绕过现有安装保护；目标名称已存在等冲突不会静默覆盖已有 Skill。

以下链接会被拒绝：

```text
# 名称包含大写字母
ftai://skills/install?name=Demo&url=https%3A%2F%2Fexample.com%2FSKILL.md

# 下载地址不是 HTTP 或 HTTPS
ftai://skills/install?name=demo&url=ftp%3A%2F%2Fexample.com%2FSKILL.md

# 下载地址包含内嵌凭据
ftai://skills/install?name=demo&url=https%3A%2F%2Fuser%3Asecret%40example.com%2FSKILL.md

# 缺少 url
ftai://skills/install?name=demo

# name 重复
ftai://skills/install?name=demo&name=other&url=https%3A%2F%2Fexample.com%2FSKILL.md

# origin 包含非根路径，不是精确 Origin
ftai://skills/install?name=demo&url=https%3A%2F%2Fexample.com%2FSKILL.md&origin=http%3A%2F%2Fintranet.example%2Fapi

# origin 重复
ftai://skills/install?name=demo&url=https%3A%2F%2Fexample.com%2FSKILL.md&origin=http%3A%2F%2Fintranet.example&origin=http%3A%2F%2Fother.example
```

## 添加私有数据源市场（已废弃）

数据源市场改为只有一个官方市场（见 [data-source-market.md](../features/data-source-market.md)），不再支持私有市场。0.14.12 之后的版本不再处理 `ftai://data-sources/market/add`，打开这类链接没有反应，同其他认不出的 `ftai://` 链接；0.14.12 及以前的版本照旧处理。不要再分发这类链接。

## 文档维护规则

新增 URL Scheme 时，请在同一个变更中完成以下事项：

1. 在「路由一览」中登记用途、规范 URL 和状态。
2. 新增详细章节，说明完整语法、每个参数的类型和约束、编码方式、成功行为及拒绝条件。
3. 提供至少一个完整可用示例，以及推荐的程序化生成方式。
4. 若修改既有语法，明确兼容性和废弃策略，不要只更新实现或测试而遗漏本文档。
