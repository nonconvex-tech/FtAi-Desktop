import { existsSync, readFileSync } from "node:fs";

// CHANGELOG.md 是更新说明的唯一内容源：发布流水线抽取版本小节后写入更新清单
// （electron-updater 的 latest-mac.yml / latest.yml 与 Tauri 桥接用的 latest.json）
// 与 GitLab Release。解析器故意保持严格，宁可让标签流水线失败，也不要发出一条
// 内容缺失或串到相邻版本的更新说明。
//
// 条目行尾可带 `<!-- internal -->` 标记，表示仅内部员工可见。不同消费方各取所需：
// - 更新清单同时写 notesLocalized（对外，内部条目已过滤）与
//   notesLocalizedInternal（含内部条目，供内部员工的应用内弹窗展示）；
// - GitLab Release 使用含内部条目的版本；
// - 官网更新记录页（ft-ai-desktop-site 仓库）按同一标记过滤，两边需同步。

// 与 packages/client/app/src/client/i18n/index.ts 的 APP_LOCALES 保持一致；FALLBACK_LOCALE 为必填语言。
export const CHANGELOG_LOCALES = ["zh-CN", "en-US"];
export const FALLBACK_LOCALE = "zh-CN";

const VERSION_HEADING = /^##\s+(?:v)?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\s*(?:-.*)?$/;
const LOCALE_HEADING = /^###\s+(\S+)\s*$/;
const INTERNAL_BULLET = /^\s*-\s+.*<!--\s*internal\s*-->\s*$/;

/**
 * 抽取指定版本的双语更新说明。
 *
 * @param {string} content CHANGELOG.md 全文
 * @param {string} version 目标版本号，允许带前导 v
 * @param {{ includeInternal?: boolean }} [options] 是否保留内部条目（去掉标记注释）
 * @returns {Record<string, string>} 语言到说明正文的映射，至少包含 FALLBACK_LOCALE
 */
export function extractReleaseNotes(content, version, { includeInternal = false } = {}) {
  const targetVersion = version.trim().replace(/^v/, "");
  const lines = content.split(/\r?\n/);

  let insideTargetVersion = false;
  let currentLocale = null;
  /** @type {Map<string, string[]>} */
  const collected = new Map();

  for (const line of lines) {
    const versionMatch = VERSION_HEADING.exec(line);
    if (versionMatch) {
      // 命中下一个版本标题即结束采集，避免把相邻版本的内容并进来。
      if (insideTargetVersion) break;
      insideTargetVersion = versionMatch[1] === targetVersion;
      currentLocale = null;
      continue;
    }

    if (!insideTargetVersion) continue;

    const localeMatch = LOCALE_HEADING.exec(line);
    if (localeMatch) {
      const locale = localeMatch[1];
      if (!CHANGELOG_LOCALES.includes(locale)) {
        throw new Error(
          `CHANGELOG ${targetVersion} 使用了不支持的语言小节 "${locale}"，仅允许 ${CHANGELOG_LOCALES.join(" / ")}`,
        );
      }
      if (collected.has(locale)) {
        throw new Error(`CHANGELOG ${targetVersion} 存在重复的 "${locale}" 小节`);
      }
      currentLocale = locale;
      collected.set(locale, []);
      continue;
    }

    if (currentLocale) {
      const isInternal = INTERNAL_BULLET.test(line.trimEnd());
      if (isInternal && !includeInternal) continue;
      // 保留内部条目时也要去掉标记注释，避免它原样进 GitLab Release。
      const cleaned = isInternal
        ? line.replace(/\s*<!--\s*internal\s*-->\s*$/, "")
        : line;
      collected.get(currentLocale).push(cleaned);
    }
  }

  if (!insideTargetVersion) {
    throw new Error(`CHANGELOG.md 缺少版本 ${targetVersion} 的小节（期望标题形如 "## ${targetVersion} - YYYY-MM-DD"）`);
  }

  /** @type {Record<string, string>} */
  const notes = {};
  for (const [locale, body] of collected) {
    const text = body.join("\n").trim();
    if (text) notes[locale] = text;
  }

  if (!notes[FALLBACK_LOCALE]) {
    throw new Error(`CHANGELOG ${targetVersion} 的 "${FALLBACK_LOCALE}" 小节缺失或为空`);
  }

  return notes;
}

/**
 * 更新清单共用的双语说明字段，客户端由 packages/client/app/src/client/lib/updater-notes.ts 按语言与身份取用。
 *
 * @param {string} content CHANGELOG.md 全文
 * @param {string} version 目标版本号，允许带前导 v
 */
export function extractUpdateNotes(content, version) {
  return {
    notesLocalized: extractReleaseNotes(content, version),
    notesLocalizedInternal: extractReleaseNotes(content, version, { includeInternal: true }),
  };
}

/**
 * 从指定 CHANGELOG.md 抽取当前版本的双语更新说明，供构建期固化进客户端包。
 * 开发期或开源仓库尚未写入对应版本小节时返回 null，不阻断本地构建；正式发版由 release 流水线的校验严格拦截。
 *
 * @param {string} changelogPath CHANGELOG.md 路径
 * @param {string} version 目标版本号
 * @returns {{ notesLocalized: Record<string, string>, notesLocalizedInternal: Record<string, string> } | null}
 */
export function loadBundledReleaseNotes(changelogPath, version) {
  if (!changelogPath || !version || !existsSync(changelogPath)) return null;
  try {
    return extractUpdateNotes(readFileSync(changelogPath, "utf8"), version);
  } catch {
    return null;
  }
}

/**
 * 把更新说明渲染成可追加到 electron-updater yml 清单末尾的行。
 * JSON 是 YAML 的子集，每个字段写成一行 flow mapping，免去手写 YAML 转义。
 *
 * @param {string} content CHANGELOG.md 全文
 * @param {string} version 目标版本号，允许带前导 v
 * @returns {string[]}
 */
export function updateNotesYamlLines(content, version) {
  return Object.entries(extractUpdateNotes(content, version))
    .map(([field, notes]) => `${field}: ${JSON.stringify(notes)}`);
}
