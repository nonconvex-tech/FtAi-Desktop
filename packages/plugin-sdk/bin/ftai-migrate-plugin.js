#!/usr/bin/env node
// 命令入口随源码提交：pnpm 安装时只给已存在的文件建命令，而 lib/ 要构建后才有，
// 指向 lib/ 的话，干净的 workspace 里装完依赖就没有这个命令。
import '../lib/migrate-cli.js'
