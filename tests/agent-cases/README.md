# Agent 走查测试

用具备计算机操作能力的 Agent（Codex 等）按 case 文件真实使用 **FtAi-开源金融终端**（FtAi Desktop），自行探索、发现并报告问题。这不是回归门禁，也不产出脚本；它补的是脚本断言写不好的语义与体验问题。

## 环境

- 在独立的测试机（推荐 macOS 虚拟机）上跑，不在开发机上跑。一次性准备：Node 22 + pnpm、Rust 工具链、clone 本仓库、启动 App 登录测试账号并配好 provider。之后不再手动干预。
- 每次运行在测试机上执行，取最新分支构建并直接打开：

  ```bash
  git pull && pnpm install --frozen-lockfile && pnpm package:dir && open "dist-package/mac-arm64/FtAi Desktop.app"
  ```

  `package:dir` 产出正式打包结构，登录态保存在 userData，跨构建保留。
- 构建要用固定的代码签名身份签名：钥匙串条目的 ACL 绑定代码签名身份，未签名或 ad-hoc 签名的构建每次编译都是新身份，宿主读凭据时会弹系统钥匙串密码框，Agent 无法继续。用自己的 Developer ID Application 证书：在测试机的 `~/.zshrc` 里导出 `CSC_LINK`（`.p12` 文件路径）与 `CSC_KEY_PASSWORD`，electron-builder 会自行导入临时钥匙串。不配置 Apple 公证凭据，本地运行不需要公证。
- 校验签名是否生效：

  ```bash
  codesign -dvv "dist-package/mac-arm64/FtAi Desktop.app" 2>&1 | grep Authority
  ```

  应出现 `Developer ID Application`。构建日志里的 `skipped macOS notarization` 是预期的。
- 全新系统缺少 Apple 的中间 CA，会报 `CSSMERR_TP_NOT_TRUSTED` 并跳过签名。从 <https://www.apple.com/certificateauthority/> 下载 `DeveloperIDCA.cer` 与 `DeveloperIDG2CA.cer`，`security import <file> -k ~/Library/Keychains/login.keychain-db` 导入后重新构建。
- App 本身不加任何测试专用配置或开关。

## 运行一个 case

1. 把 case 文件全文交给 Agent，并附上本文件。
2. Agent 自行找到入口完成目标；case 只给验收标准，不给操作步骤，探索过程本身就是走查内容。
3. Agent 按 case 里的「定级」与「证据」要求提交结果。

## Agent 须知

- 以普通用户身份操作，不查阅源码，不使用调试工具。
- 遵守 case 的「禁忌」；未列出但明显有破坏性的操作（删除数据、修改系统设置、对外发送内容）同样禁止。
- 日志目录：App 日志（含宿主日志）在 `~/Library/Logs/FtAi Desktop/`。菜单里的「发送问题反馈」会打包最近日志，作为证据优先使用它。
- 每个问题必须复现至少两次才能定级；只出现一次的单列为「疑似」。
- 分不清是缺陷还是刻意设计时，如实描述现象并标注「待确认」，不要自行下结论。

## Case 文件格式

文件名 `NNN-<slug>.md`，章节固定为：目标、前置状态、验收标准、定级、禁忌、证据。验收标准写可观察的结果，不写步骤。定级四档：阻塞、严重、一般、轻微。
