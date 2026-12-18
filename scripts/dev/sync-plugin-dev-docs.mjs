#!/usr/bin/env node
/**
 * 内置技能 plugin-dev 随应用带一份插件开发文档（apps/rust-host/builtin/skills/plugin-dev/references/docs/），与所装版本的契约
 * 一致、离线可读。真源是 docs/plugins/：改了文档后运行本脚本同步副本，守卫 tests/plugin-dev-skill-docs.test.ts 核对两边一致。
 * 副本提交进仓库，开发版与各打包路径（electron-builder、命令行包）都直接取技能目录，不另加构建步骤。
 *
 * 用法：node scripts/dev/sync-plugin-dev-docs.mjs
 */
import { cpSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const source = join(root, "docs", "plugins");
const target = join(root, "apps", "rust-host", "builtin", "skills", "plugin-dev", "references", "docs");

// 整个换掉：文档删掉或改名的页不留在副本里
rmSync(target, { recursive: true, force: true });
cpSync(source, target, { recursive: true });
console.log(`synced ${source} -> ${target}`);
