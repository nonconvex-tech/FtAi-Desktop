---
description: 把 FtAi 装到 Linux 服务器上，用手机或电脑远程使用它。
---

# Linux 服务器

把 FtAi 装到 Linux 服务器上，你就能在手机或另一台电脑上使用这台服务器：让 FtAi 查看和修改服务器上的文件、运行命令，需要你确认的操作会发到你手边的设备上。

Linux 上的 FtAi 是一个命令行工具，名字是 `ftai`。

## 安装

```bash
curl -fsSL https://ftai.chat/desktop/install.sh | sh
```

支持 64 位（x86_64）的 Linux 发行版，例如 Ubuntu 20.04、Debian 10、RHEL 8 及更新的版本；不支持 Alpine。安装不需要 root 权限。

## 开始使用

安装完成后，终端会接着带你完成设置（没有接着设置时，运行 `ftai setup`）：

1. 登录 FtAi 账号：终端里会显示一个登录码。
   - **电脑**：在 FtAi Desktop 里点击「添加新的 Linux 服务器」，输入这个登录码。
   - **没有电脑端时**：按终端里的提示，在任意设备的浏览器中确认。
2. 设置会自动开启远程控制，并让这台服务器开机后自动恢复。
3. 配对：电脑端找到这台服务器后会显示一串 6 位数字，在终端里输入它。用手机时，打开微信里的 FtAi 小程序，在设备列表中选择这台服务器（以主机名出现），在终端里输入手机上显示的验证码。

配对完成后，终端里的设置就结束了，服务器会在后台一直运行。

也可以不经过手机或电脑，直接在服务器的终端里交给 FtAi 一个任务（默认使用当前账号的默认模型，可用 `ftai models` 查看全部模型）：

```bash
ftai run "总结当前目录的报错日志"
```

需要为终端开启 Tab 命令补全时，运行 `ftai completion install`（支持 bash、zsh、fish）；遇到环境或沙箱问题时，运行 `ftai doctor` 查看诊断与修复命令。

## 升级与卸载

升级运行 `ftai upgrade`，已是最新版本时什么也不做；登录状态和对话都会保留。以 root 身份安装的，用 root 运行。还没有这条命令的旧版本，重新运行安装命令升级。

卸载：

```bash
ftai remote off
ftai stop
rm -rf ~/.local/share/ftai ~/.local/bin/ftai
```

以 root 身份安装时，要删除的是 `/opt/ftai` 和 `/usr/local/bin/ftai`。对话、设置和登录状态保存在 `~/.ftai`，不再需要时一并删除。

## 从镜像克隆的服务器

从同一个镜像克隆出来的服务器，在远程控制中会互相顶掉。克隆后，在新服务器上运行 `ftai stop`，再删除 `~/.ftai/installation_id`。
