#!/usr/bin/env node
/**
 * 用旧版 Rust 实现（对照工具 examples/dump_rollout_turns，见 shared/legacy-rust.mjs）重新生成回放的期望轮次，期望值不手写：
 * - tests/fixtures/rollouts/ 下每个场景 `<名字>.jsonl` → `<名字>.turns.json`；
 * - tests/fixtures/samples/<样本>/ftai/ 下每个 rollout（匿名化的真实样本，由 0.12 的 make-fixture.mjs 生成）→ `<样本>/expected/turns/<文件名>.json`。
 * 改了场景文件或重新生成样本后运行一次，需用 FTAI_LEGACY_RUST_DIR 指向旧版 src-rust；期望值留在仓库里，单测不需要它。
 *
 * 用法：node apps/rust-host/plugins/importer/scripts/update-rollout-fixtures.mjs
 */

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { goldenTool } from './shared/legacy-rust.mjs'

const PACKAGE = fileURLToPath(new URL('../', import.meta.url))
const SCENARIOS = join(PACKAGE, 'tests/fixtures/rollouts')
const SAMPLES = join(PACKAGE, 'tests/fixtures/samples')
const ROLLOUT = /\.jsonl(\.zst)?$/

const GOLDEN_BIN = goldenTool({ always: true })

/** 每个 rollout 文件 → 期望值写到哪里。 */
const targets = new Map()
for (const name of await readdir(SCENARIOS)) {
  if (ROLLOUT.test(name)) targets.set(join(SCENARIOS, name), join(SCENARIOS, `${name.replace(ROLLOUT, '')}.turns.json`))
}
for (const sample of existsSync(SAMPLES) ? await readdir(SAMPLES) : []) {
  const expected = join(SAMPLES, sample, 'expected/turns')
  await rm(expected, { recursive: true, force: true })
  await mkdir(expected, { recursive: true })
  for (const entry of await readdir(join(SAMPLES, sample, 'ftai'), { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && ROLLOUT.test(entry.name)) targets.set(join(entry.parentPath, entry.name), join(expected, `${entry.name.replace(ROLLOUT, '')}.json`))
  }
}

const run = spawnSync(GOLDEN_BIN, [...targets.keys()], { maxBuffer: 2 ** 30 })
if (run.status !== 0) throw new Error(run.stderr.toString())
for (const line of run.stdout.toString('utf8').trim().split('\n')) {
  const { path, turns, error } = JSON.parse(line)
  if (error !== undefined) throw new Error(`${path}: ${error}`)
  const target = targets.get(path)
  await writeFile(target, `${JSON.stringify(turns, null, 2)}\n`)
  console.log(`${basename(target)}: ${String(turns.length)} turns`)
}
