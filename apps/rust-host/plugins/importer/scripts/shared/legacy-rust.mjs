/**
 * 回放的对照工具：旧版 Rust 实现里 ftai-rollout crate 的 examples/dump_rollout_turns（M4 第 1 项 1a 加的）。
 *
 * src-rust 已在 M6.6 从仓库删除，`release/0.11` 上也没有这个工具。对照时取出删除前最后一个提交，
 * 用环境变量 FTAI_LEGACY_RUST_DIR 指向其中的 src-rust：
 *
 *   git worktree add ../ftai-legacy-rust 71c21d30
 *   FTAI_LEGACY_RUST_DIR=../ftai-legacy-rust/src-rust node apps/rust-host/plugins/importer/scripts/update-rollout-fixtures.mjs
 *
 * 期望轮次已经存在 tests/fixtures 里，单测不需要它。
 */

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** 旧版 src-rust 的目录；没设或不对时报错退出，说明怎么取。 */
export function legacyRustDir() {
  const dir = process.env.FTAI_LEGACY_RUST_DIR
  if (dir === undefined || dir === '' || !existsSync(join(dir, 'core/rollout/examples/dump_rollout_turns.rs'))) {
    console.error('需要旧版 Rust 实现：先 `git worktree add ../ftai-legacy-rust 71c21d30`，再设 FTAI_LEGACY_RUST_DIR=../ftai-legacy-rust/src-rust')
    process.exit(1)
  }
  return resolve(dir)
}

/** 对照工具的路径；还没编译时按需用 cargo 编译（always 为 true 时总是重新编译）。 */
export function goldenTool({ always = false } = {}) {
  const rust = legacyRustDir()
  const bin = join(rust, 'target/debug/examples/dump_rollout_turns')
  if (always || !existsSync(bin)) {
    execFileSync('cargo', ['build', '-q', '-p', 'ftai-rollout', '--example', 'dump_rollout_turns'], { cwd: rust, stdio: 'inherit' })
  }
  if (!existsSync(bin)) throw new Error(`missing ${bin}`)
  return bin
}
