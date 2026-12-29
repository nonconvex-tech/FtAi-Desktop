import DOMPurify from 'dompurify'
import MarkdownIt, { type Token } from 'markdown-it'
import markdownItCjkFriendly from 'markdown-it-cjk-friendly'
import { katex } from '@mdit/plugin-katex'
import { markdownLinkIconHtml, QUOTE_LINK_ICON_HTML, serializeSkillEditorToken, skillChipIconHtml } from '@/lib/markdown-links'
import { parseQuoteLink, withoutPartialQuoteLink } from '@/lib/quote-link'
import { QUOTE_SOURCE_ATTR } from '@/lib/quote-markdown'
import { findSkillGestures, type ResolvedInlineSkill } from '@/lib/skill-gestures'
import { skillScopeKey } from '@/lib/skill-presentation'
import { resolveFileReference } from '@/lib/local-file-reference'
import type { MessageScope } from '@/i18n/react'
import { parseStockCardParams } from '@/services/stock-quote.service'
import type { StockCardParams } from '@/types/stock-quote'

export type MarkdownNode = { type: 'html'; key: string; html: string } | { type: 'fence'; key: string; lang: string; content: string; html: string } | { type: 'stock-card'; key: string; params: StockCardParams; cardIndex: number }
type MarkdownEngine = InstanceType<typeof MarkdownIt>
let highlight: Promise<typeof import('highlight.js')> | undefined
let highlighter: typeof import('highlight.js')['default'] | undefined
let sharedEngine: MarkdownEngine | undefined
let highlightAttached = false

/**
 * 静态文档渲染结果的轻量 LRU 缓存（上限 256 条）：
 * 仅用于无图片、非流式、且高亮器就绪（或无代码块）的纯渲染结果，
 * 切会话或重挂载消息列表时跳过重复的 markdown-it / KaTeX / DOMPurify。
 */
const STATIC_CACHE_LIMIT = 256
const staticDocumentCache = new Map<string, MarkdownNode[]>()
function getCachedNodes(key: string): MarkdownNode[] | undefined {
  const hit = staticDocumentCache.get(key)
  if (!hit) return undefined
  staticDocumentCache.delete(key)
  staticDocumentCache.set(key, hit)
  return hit
}
function setCachedNodes(key: string, nodes: MarkdownNode[]): void {
  if (staticDocumentCache.has(key)) staticDocumentCache.delete(key)
  staticDocumentCache.set(key, nodes)
  if (staticDocumentCache.size > STATIC_CACHE_LIMIT) {
    const oldest = staticDocumentCache.keys().next().value
    if (oldest !== undefined) staticDocumentCache.delete(oldest)
  }
}

/** quoteLinks：把指回引用原文的链接画成可点的标记，只有对话里的回复打开；关掉时只显示链接文字。
 * tableActions：表格包进带复制、下载按钮的卡片，默认开；插件与更新说明用的 MarkdownView 关掉，一方插件可经内部的 PluginMarkdown 打开。 */
type MarkdownOptions = { cwd?: string; allowRemoteImages?: boolean; stockCards?: boolean; tableActions?: boolean; locale?: string; cache?: boolean; streaming?: boolean; quoteLinks?: boolean; skills?: readonly ResolvedInlineSkill[]; readImage: (path: string) => Promise<string | undefined> }
type MarkdownRenderEnv = { tableActions: boolean; quoteLinks?: boolean; t: MessageScope['t']; skipHighlight?: boolean; skills?: ReadonlyMap<string, ResolvedInlineSkill> }

function skillCacheFingerprint(skills: readonly ResolvedInlineSkill[] | undefined): string {
  if (!skills?.length) return ''
  return skills.map((skill) => `${skill.name}\x1f${skill.displayName}\x1f${skill.path}\x1f${skill.scope ?? ''}\x1f${skill.description}`).join('\x1e')
}

function isTokenBoundaryWhitespace(token: Token | undefined, edge: 'before' | 'after'): boolean {
  if (!token) return true
  if (token.type === 'softbreak' || token.type === 'hardbreak') return true
  if (token.type === 'text') {
    if (!token.content) return true
    const ch = edge === 'before' ? token.content.charAt(token.content.length - 1) : token.content.charAt(0)
    return /\s/.test(ch)
  }
  return false
}
/** 每段正文最多渲染的行情卡片数，多出的仍按代码块显示。 */
const MAX_STOCK_CARDS = 8
function parseStockCard(content: string): StockCardParams | null {
  try { return parseStockCardParams(JSON.parse(content)) } catch { return null }
}
export type MarkdownDocument = { nodes: MarkdownNode[]; resolve?: () => Promise<MarkdownNode[]> }

/** 代码块与表格顶栏的图标，照抄 Tabler 的 copy、check、download。 */
const COPY_ICON_PATHS = '<path d="M7 9.667a2.667 2.667 0 0 1 2.667 -2.667h8.666a2.667 2.667 0 0 1 2.667 2.667v8.666a2.667 2.667 0 0 1 -2.667 2.667h-8.666a2.667 2.667 0 0 1 -2.667 -2.667l0 -8.666"/><path d="M4.012 16.737a2.005 2.005 0 0 1 -1.012 -1.737v-10c0 -1.1 .9 -2 2 -2h10c.75 0 1.158 .385 1.5 1"/>'
const CHECK_ICON_PATHS = '<path d="M5 12l5 5l10 -10"/>'
const DOWNLOAD_ICON_PATHS = '<path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2 -2v-2"/><path d="M7 11l5 5l5 -5"/><path d="M12 4l0 12"/>'
const svgIcon = (size: number, paths: string, className?: string) =>
  `<svg${className ? ` class="${className}"` : ''} width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${paths}</svg>`
const TABLE_COPY_ICON = svgIcon(14, COPY_ICON_PATHS, 'table-block-copy-icon')
const TABLE_CHECK_ICON = svgIcon(14, CHECK_ICON_PATHS, 'table-block-check-icon')
const TABLE_DOWNLOAD_ICON = svgIcon(14, DOWNLOAD_ICON_PATHS)
/** 焦点环类：拼进 HTML 字符串的链接都用它，令牌改名时只改这一处。 */
const FOCUS_RING_CLASS = 'focus-ring'

/**
 * 进程级共享 MarkdownIt + CJK + KaTeX 引擎：语言文案通过每次 render 的 `env.t` 注入，
 * 避免每条聊天消息各自初始化一整套解析器、规则链与 KaTeX 插件。
 */
function getSharedMarkdownEngine(): MarkdownEngine {
  if (sharedEngine) return sharedEngine
  const translate = (env: unknown): MessageScope['t'] =>
    (env as MarkdownRenderEnv | undefined)?.t ?? ((key: string) => key)
  // markdown-it：启用表格、链接、换行；禁用内联 HTML（金融场景防注入）
  const md = new MarkdownIt({ html: false, linkify: true, breaks: true });
  // CommonMark 规定强调符号紧邻标点时不成立，导致中文里的 `**加粗。**后续` 原样显示；
  // cjk-friendly 放宽 CJK 标点判定，让模型输出的中文加粗能正常渲染。
  md.use(markdownItCjkFriendly);
  md.linkify.set({ fuzzyLink: false, fuzzyEmail: false });

  // Codex 对连续含汉字的段落单独标定底距；检查行内文本，避免把链接地址误当作正文。
  md.renderer.rules.paragraph_open = (tokens, index, options, _env, self) => {
    if (tokens[index + 1]?.children?.some((token) => /\p{Script=Han}/u.test(token.content))) {
      tokens[index].attrSet("data-markdown-han-text", "true");
    }
    return self.renderToken(tokens, index, options);
  };

  const defaultValidateLink = md.validateLink.bind(md);
  md.validateLink = (url) => /^file:/i.test(url) || defaultValidateLink(url);

  // 将真实目标保存在 data 属性中，href 只保留安全占位符。
  // 这样未知协议也能进入统一反馈，同时浏览器菜单无法绕过点击确认直接导航。
  md.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
    const token = tokens[index];
    // 同一文档在资源完成后会再次渲染；保留真实地址，不能把安全占位 # 当成新目标。
    const href = String(token.attrGet("data-resource-href") ?? token.attrGet("href") ?? "");
    if (href && !token.attrGet("data-resource-href")) {
      token.attrSet("data-resource-href", href);
      token.attrSet("href", "#");
      token.attrJoin("class", `markdown-resource-link ${FOCUS_RING_CLASS}`);
    }
    const openingTag = renderer.renderToken(tokens, index, options);
    const wrapsImage = tokens[index + 1]?.type === "image" && tokens[index + 2]?.type === "link_close";
    return href && !wrapsImage ? `${openingTag}${markdownLinkIconHtml(href)}` : openingTag;
  };

  // 插件、数据源、会话三种提及同为语义标签：不可点击，仅展示 @Label，title 里露出目标地址。
  // 解析与渲染骨架相同，只差起始字符、匹配式与 data 属性，统一由 registerMention 注册。
  const registerMention = (rule: {
    name: string
    start: number
    pattern: RegExp
    toMeta: (match: RegExpMatchArray) => { label: string; serialized: string; title?: string }
    dataAttr: string
    ariaKey: string
  }) => {
    md.inline.ruler.before("link", rule.name, (state, silent) => {
      if (state.src.charCodeAt(state.pos) !== rule.start) return false;
      const match = state.src.slice(state.pos).match(rule.pattern);
      if (!match) return false;
      if (!silent) state.push(rule.name, "span", 0).meta = rule.toMeta(match);
      state.pos += match[0].length;
      return true;
    });
    md.renderer.rules[rule.name] = (tokens, index, _options, env) => {
      const { label, serialized, title } = tokens[index].meta as { label: string; serialized: string; title?: string };
      const ariaLabel = md.utils.escapeHtml(translate(env)(rule.ariaKey, { name: label }));
      const titleAttr = title === undefined ? "" : ` title="${md.utils.escapeHtml(title)}"`;
      return `<span class="markdown-mention" ${rule.dataAttr}="true" data-serialized="${md.utils.escapeHtml(serialized)}"${titleAttr} aria-label="${ariaLabel}">@${md.utils.escapeHtml(label)}</span>`;
    };
  };
  registerMention({
    name: "plugin_mention",
    start: 0x5b,
    pattern: /^\[@([^\]]+)\]\(plugin:\/\/([^)]+)\)/,
    toMeta: (match) => ({ label: match[1], serialized: `[@${match[1]}](plugin://${match[2]})`, title: match[2] }),
    dataAttr: "data-plugin-mention",
    ariaKey: "chat.pluginLabel",
  });
  registerMention({
    name: "data_mention",
    start: 0x5b,
    pattern: /^\[@([^\]]+)\]\(data:\/\/([^)]+)\)/,
    toMeta: (match) => ({ label: match[1], serialized: `[@${match[1]}](data://${match[2]})`, title: match[2] }),
    dataAttr: "data-data-mention",
    ariaKey: "chat.dataMentionLabel",
  });
  // 会话提及（`@[标题](ftai-session:…)`，历史会话里是旧前缀 `dsh-session:`，见 lib/markdown-links）。
  registerMention({
    name: "session_mention",
    start: 0x40,
    pattern: /^@\[((?:\\.|[^\\\]\n])*)\]\(((?:ftai|dsh)-session:[A-Za-z0-9_-]+)\)/,
    toMeta: (match) => ({ label: match[1].replace(/\\(.)/g, "$1"), serialized: match[0] }),
    dataAttr: "data-session-mention",
    ariaKey: "chat.sessionMentionLabel",
  });

  // 模型回复里指回引用原文的链接（见 lib/quote-link）：先于普通链接识别，点击由正文组件接管。
  md.inline.ruler.before("link", "quote_link", (state, silent) => {
    if (state.src.charCodeAt(state.pos) !== 0x5b) return false;
    const link = parseQuoteLink(state.src.slice(state.pos));
    if (!link) return false;
    if (!silent) {
      const token = state.push("quote_link", "a", 0);
      token.content = link.label;
      token.meta = { referenceId: link.referenceId };
    }
    state.pos += link.length;
    return true;
  });
  md.renderer.rules.quote_link = (tokens, index, _options, env) => {
    const token = tokens[index]!, label = md.utils.escapeHtml(token.content);
    if (!(env as MarkdownRenderEnv | undefined)?.quoteLinks) return label;
    const { referenceId } = token.meta as { referenceId: string };
    return `<a href="#" class="markdown-resource-link ${FOCUS_RING_CLASS}" data-quote-link="${md.utils.escapeHtml(referenceId)}">${QUOTE_LINK_ICON_HTML}${label}</a>`;
  };

  // 用户消息里实际触发的 Skill 手势（`/<name>`）：`/` 不是 markdown-it 的默认文本终止符，
  // 因此在 inline 解析完成后按文本节点拆分，天然跳过行内代码、围栏代码块、公式与已有链接。
  md.core.ruler.after("inline", "skill_mention", (state) => {
    const skills = (state.env as MarkdownRenderEnv | undefined)?.skills;
    if (!skills?.size) return;
    for (const block of state.tokens) {
      if (block.type !== "inline" || !block.children?.length) continue;
      const children = block.children;
      let linkDepth = 0;
      let mutated = false;
      const next: Token[] = [];
      for (let index = 0; index < children.length; index += 1) {
        const child = children[index]!;
        if (child.type === "link_open") { linkDepth += 1; next.push(child); continue; }
        if (child.type === "link_close") { linkDepth = Math.max(0, linkDepth - 1); next.push(child); continue; }
        if (linkDepth > 0 || child.type !== "text" || !child.content.includes("/")) {
          next.push(child);
          continue;
        }
        const raw = child.content;
        const matches = findSkillGestures(raw).filter((item) => {
          if (!skills.has(item.name)) return false;
          if (item.start === 0 && !isTokenBoundaryWhitespace(children[index - 1], "before")) return false;
          if (item.end === raw.length && !isTokenBoundaryWhitespace(children[index + 1], "after")) return false;
          return true;
        });
        if (!matches.length) {
          next.push(child);
          continue;
        }
        mutated = true;
        let cursor = 0;
        for (const item of matches) {
          if (item.start > cursor) {
            const before = new state.Token("text", "", 0);
            before.content = raw.slice(cursor, item.start);
            next.push(before);
          }
          const skillToken = new state.Token("skill_mention", "span", 0);
          skillToken.meta = { skill: skills.get(item.name) };
          next.push(skillToken);
          cursor = item.end;
        }
        if (cursor < raw.length) {
          const after = new state.Token("text", "", 0);
          after.content = raw.slice(cursor);
          next.push(after);
        }
      }
      if (mutated) block.children = next;
    }
  });

  md.renderer.rules.skill_mention = (tokens, index, _options, env) => {
    const skill = (tokens[index].meta as { skill?: ResolvedInlineSkill } | null)?.skill;
    if (!skill) return "";
    const tr = translate(env);
    const labelText = skill.displayName || skill.name;
    const label = md.utils.escapeHtml(labelText);
    const serialized = md.utils.escapeHtml(
      skill.path ? serializeSkillEditorToken(labelText, skill.path) : `/${skill.name}`,
    );
    const ariaLabel = md.utils.escapeHtml(tr("chat.skillMentionLabel", { name: labelText }));
    const detailText = skill.path ? `${tr(skillScopeKey(skill.scope))} · ${skill.path}` : `/${skill.name}`;
    const detail = md.utils.escapeHtml(detailText);
    const descAttr = skill.description ? ` data-markdown-tooltip-desc="${md.utils.escapeHtml(skill.description)}"` : "";
    const inner = `${skillChipIconHtml("markdown-skill-mention-icon")}<span class="markdown-skill-mention-label">${label}</span>`;
    if (skill.path) {
      const escapedPath = md.utils.escapeHtml(skill.path);
      return `<a href="#" class="markdown-skill-mention ${FOCUS_RING_CLASS}" data-skill-mention="true" data-skill-path="${escapedPath}" data-serialized="${serialized}" data-markdown-tooltip="${detail}" data-markdown-tooltip-title="${label}"${descAttr} aria-label="${ariaLabel}">${inner}</a>`;
    }
    return `<span class="markdown-skill-mention" data-skill-mention="true" data-serialized="${serialized}" data-markdown-tooltip="${detail}" data-markdown-tooltip-title="${label}"${descAttr} aria-label="${ariaLabel}">${inner}</span>`;
  };

  // 替换默认 fence 渲染器：输出带语言标头 + 独立复制按钮的代码块卡片。
  // 语言名与按钮文字由样式从 data-* 画出：它们不是正文，跨代码块选中、复制和引用时不能混进内容。
  md.renderer.rules.fence = (tokens, index, options, env) => {
    const token = tokens[index];
    const info = token.info ? md.utils.unescapeAll(token.info).trim() : "";
    const lang = info ? info.split(/\s+/)[0] : "";
    let highlighted = "";

    const renderEnv = env as MarkdownRenderEnv | undefined;
    if (options.highlight && !renderEnv?.skipHighlight) {
      highlighted = options.highlight(token.content, lang, "") || md.utils.escapeHtml(token.content);
    } else {
      highlighted = md.utils.escapeHtml(token.content);
    }

    const langClass = lang ? ` language-${md.utils.escapeHtml(lang)}` : "";
    const langLabel = md.utils.escapeHtml(lang || "text");
    const tr = translate(env);
    const copyLabel = md.utils.escapeHtml(tr("common.copy"));
    const copiedLabel = md.utils.escapeHtml(tr("common.copied"));

    return (
      `<div class="code-block-card" data-code-block="true">`
      + `<div class="code-block-header" data-code-lang="${langLabel}">`
      + `<button type="button" class="code-block-copy-btn" data-code-block-copy="true" data-copy-label="${copyLabel}" data-copied-label="${copiedLabel}" aria-label="${copyLabel}" title="${copyLabel}">`
      + svgIcon(13, COPY_ICON_PATHS, 'code-block-copy-icon')
      + svgIcon(13, CHECK_ICON_PATHS, 'code-block-check-icon')
      + `</button>`
      + `</div>`
      + `<pre class="code-block-pre"><code class="hljs${langClass}">${highlighted}</code></pre>`
      + `</div>`
    );
  };

  // 表格包进与代码块同款的卡片：顶栏右侧是复制、下载两个图标按钮，点击由 Markdown 组件委托处理。
  // 引用与批注按正文文本节点的偏移定位，卡片不能往正文里加文字：「表格」两字由样式从 data-table-label 画出，按钮只有图标，
  // 标签之间也不留换行，表格之后已有的引用与批注位置不变。
  const tableAction = (action: "copy" | "download", label: string, icons: string) => {
    const text = md.utils.escapeHtml(label);
    return `<button type="button" class="table-block-action" data-table-action="${action}" data-markdown-tooltip="${text}" aria-label="${text}"${action === "download" ? ' aria-haspopup="menu"' : ""}>${icons}</button>`;
  };
  md.renderer.rules.table_open = (tokens, index, options, env, self) => {
    const renderEnv = env as MarkdownRenderEnv | undefined;
    if (!renderEnv?.tableActions) return self.renderToken(tokens, index, options);
    const tr = translate(env);
    return (
      `<div class="table-block-card" data-table-block="true">`
      + `<div class="table-block-header" data-table-label="${md.utils.escapeHtml(tr("chat.table.label"))}"><div class="table-block-actions">`
      + tableAction("copy", tr("chat.table.copy"), TABLE_COPY_ICON + TABLE_CHECK_ICON)
      + tableAction("download", tr("chat.table.download"), TABLE_DOWNLOAD_ICON)
      + `</div></div><div class="table-block-scroll">${self.renderToken(tokens, index, options)}`
    );
  };
  md.renderer.rules.table_close = (tokens, index, options, env, self) => `${self.renderToken(tokens, index, options)}${(env as MarkdownRenderEnv | undefined)?.tableActions ? "</div></div>" : ""}`;

  // 公式：GPT 系模型多用 `\(…\)` / `\[…\]`，Claude、Gemini 多用 `$…$` / `$$…$$`，全部识别。
  // `$` 贴着空格或右侧紧跟数字时不成公式，「$100 到 $200」这类金额保持原文。
  // 必须在自定义 fence 渲染器之后注册：插件包装的是当时的 fence 规则，才能接管 ```math 代码块。
  // 模型写的 TeX 不规范（如数学模式里夹中文）很常见，KaTeX 的 strict 告警只会刷屏，直接忽略；
  // 真正的语法错误由 throwOnError: false 兜底，原文标红显示，不打断渲染。
  md.use(katex, {
    delimiters: "all",
    mathFence: true,
    // DOMPurify 出于 mXSS 防护会剥掉 MathML 的 semantics/annotation，留下残缺结构；只输出 HTML，
    // 不为公式放宽清洗白名单。
    output: "html",
    logger: () => "ignore" as const,
  });
  // 公式渲染成一堆定位用的字符，选中后读不出原文；把 TeX 源码带在最外层元素上，供引用还原。
  const withQuoteSource = (rule: string, sourceOf: (token: Token) => string | null) => {
    const render = md.renderer.rules[rule]!;
    md.renderer.rules[rule] = (tokens, index, options, env, self) => {
      const html = render(tokens, index, options, env, self), source = sourceOf(tokens[index]!);
      return source === null ? html : html.replace(/^<\w+/, (tag) => `${tag} ${QUOTE_SOURCE_ATTR}="${md.utils.escapeHtml(source)}"`);
    };
  };
  const displayMath = (token: Token) => `$$\n${token.content.trim()}\n$$`;
  withQuoteSource("math_inline", (token) => `$${token.content.trim()}$`);
  withQuoteSource("math_block", displayMath);
  // ```math 代码块不经过 math_block 规则，由公式插件包装的 fence 规则渲染。
  withQuoteSource("fence", (token) => token.info.trim() === "math" ? displayMath(token) : null);

  sharedEngine = md
  return md
}

/**
 * 引用内容按 Markdown 保存和发送，界面上的摘录只显示文字：去掉标记，保留换行、列表符号与代码缩进。
 */
export function markdownDisplayText(source: string): string {
  const lines: string[] = []
  // 每层列表的下一个序号，无序列表为 null。
  const lists: (number | null)[] = []
  let marker = '', cells: string[] | null = null
  for (const token of getSharedMarkdownEngine().parse(source, {})) {
    switch (token.type) {
      case 'bullet_list_open': lists.push(null); break
      case 'ordered_list_open': lists.push(Number(token.attrGet('start') ?? 1)); break
      case 'bullet_list_close':
      case 'ordered_list_close': lists.pop(); break
      case 'list_item_open': {
        const number = lists[lists.length - 1] ?? null
        marker = '  '.repeat(lists.length - 1) + (number === null ? '• ' : `${number}. `)
        if (number !== null) lists[lists.length - 1] = number + 1
        break
      }
      case 'tr_open': cells = []; break
      case 'tr_close': lines.push((cells ?? []).join('  ')); cells = null; break
      case 'inline': {
        const text = (token.children ?? []).map(child => {
          if (child.type === 'softbreak' || child.type === 'hardbreak') return '\n'
          const label = (child.meta as { label?: string } | null)?.label
          return label === undefined ? child.content : `@${label}`
        }).join('')
        if (cells) cells.push(text)
        else { lines.push(marker + text); marker = '' }
        break
      }
      case 'fence':
      case 'code_block':
      case 'math_block': lines.push(token.content.replace(/^\n+|\s+$/g, ''))
    }
  }
  return lines.join('\n')
}

function enableHighlight(md: MarkdownEngine) {
  const hljs = highlighter
  if (hljs && !highlightAttached) {
    highlightAttached = true
    md.set({ highlight(code: string, lang: string) { try { return lang && hljs.getLanguage(lang) ? hljs.highlight(code, { language: lang }).value : '' } catch { return '' } } })
  }
}

function hasClosingFence(token: { map: [number, number] | null; markup: string }, lines: readonly string[]) {
  if (!token.map) return false;
  const line = lines[token.map[1] - 1] ?? "";
  const marker = token.markup[0];
  return new RegExp(`^ {0,3}${marker}{${token.markup.length},}\\s*$`).test(line);
}

function decodeLoose(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * 判断 Markdown 图片地址是不是不带协议的本机路径。
 * 与 `resolveFileReference` 的识别顺序一致：协议相对地址按网络地址处理，
 * 带协议的地址（含 `data:`）原样保留，只有 Windows 盘符虽然形似协议但仍算本机路径。
 */
function isProtocolLessImageSource(source: string): boolean {
  if (source.startsWith("//")) return false;
  return !/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(source) || /^[a-zA-Z]:[\\/]/.test(source);
}

function fileNameFromPath(path: string): string {
  const withoutQuery = path.split(/[?#]/, 1)[0] ?? "";
  const name = withoutQuery.split(/[\\/]/).pop() ?? "";
  return decodeLoose(name);
}

function fileNameFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return decodeLoose(parsed.pathname.split("/").filter(Boolean).pop() ?? "");
  } catch {
    return "";
  }
}

function imageLabel(alt: string, reference: string): string {
  const explicit = alt.trim();
  if (explicit) return explicit;
  return /^(?:https?:)?\/\//i.test(reference)
    ? fileNameFromUrl(reference.startsWith("//") ? `https:${reference}` : reference)
    : fileNameFromPath(reference);
}

function replaceTokenWithHtml(
  token: Token,
  html: string,
): void {
  token.type = "html_inline";
  token.tag = "";
  token.nesting = 0;
  token.content = html;
  token.attrs = null;
  token.children = null;
  token.map = null;
}

/** Markdown 渲染器，统一排版、公式和链接规则；IO 注入，不允许模型图片直接触发网络请求。 */
export function createMarkdown(t: MessageScope['t']) {
  const md = getSharedMarkdownEngine()

  function imageLinkHtml(label: string, url: string, insideLink: boolean): string {
    const text = md.utils.escapeHtml(
      label ? t("chat.image.link", { alt: label }) : t("chat.image.linkNoAlt"),
    );
    const href = md.utils.escapeHtml(url);
    if (insideLink) {
      // 外层已经有链接：这里只放纯文字提示，避免产生嵌套 <a>；悬停仍能看到图片网址。
      return `<span class="markdown-image-remote" title="${href}" data-resource-href="${href}">${text}</span>`;
    }
    return `<a href="#" class="markdown-resource-link markdown-image-remote ${FOCUS_RING_CLASS}" title="${href}" data-resource-href="${href}">${text}</a>`;
  }

  function imageUnavailableHtml(label: string): string {
    const text = md.utils.escapeHtml(
      label ? t("chat.image.unavailable", { alt: label }) : t("chat.image.unavailableNoAlt"),
    );
    return `<span class="markdown-image-unavailable">${text}</span>`;
  }

  // 这个渲染器（一个 Markdown 实例）读过的本机图片，含读取失败（null）。流式增量每次都会重新解析，
  // 命中时同步换上，不再在每个增量里闪一次空位或占位；不跨实例复用，后续正文仍会重新读文件。
  let localImages: Map<string, string | null> | undefined
  /**
   * 顶层块渲染结果的缓存，只属于这个渲染器（一段正文）。流式输出每个增量都要重新解析全文，但已经写完的块
   * 源文本不再变化：它们的渲染、KaTeX、高亮与 DOMPurify 结果直接复用，只有末尾仍在增长的块重做，
   * 整段回答的渲染成本从按全文平方增长降到按增量线性增长。每次渲染后只留本次用到的键，缓存不超过当前块数。
   */
  const blockHtml = new Map<string, string>()

  /** 纯解析在渲染阶段完成；只把真正的图片读取和首次高亮加载留给 effect。 */
  function prepare(source: string, options: MarkdownOptions): MarkdownDocument {
    enableHighlight(md)
    if (options.streaming && options.quoteLinks) source = withoutPartialQuoteLink(source)
    const skillsKey = skillCacheFingerprint(options.skills)
    // 文档缓存与块缓存共用的渲染范围：影响输出的选项都进键，高亮器加载状态按调用时取。
    const renderScope = () => `${options.locale ?? ''}\0${highlighter ? '1' : '0'}\0${options.tableActions !== false ? '1' : '0'}\0${options.quoteLinks ? '1' : '0'}\0${skillsKey}\0`
    const canCache =
      options.cache !== false &&
      !!options.locale &&
      !source.includes('![') &&
      (!!highlighter || (!source.includes('```') && !source.includes('~~~')))
    const cacheKey = canCache
      ? `${renderScope()}${options.allowRemoteImages ? '1' : '0'}\0${options.stockCards ? '1' : '0'}\0${source}`
      : null
    if (cacheKey) {
      const hit = getCachedNodes(cacheKey)
      if (hit) return { nodes: hit }
    }
    const skillMap = options.skills?.length ? new Map(options.skills.map((skill) => [skill.name, skill])) : undefined
    const env: MarkdownRenderEnv = { tableActions: options.tableActions !== false, quoteLinks: options.quoteLinks === true, t, ...(skillMap ? { skills: skillMap } : {}) }
    // 共享引擎下若正文定义过全局 TeX 宏，先借 md.render('') 触发 katex 插件复位 macros，避免串味到其他消息。
    if (source.includes('\\gdef') || source.includes('\\global')) md.render('', env)
    const tokens = md.parse(source, env), pending: (() => Promise<void>)[] = []
    if (!highlighter && (source.includes('```') || source.includes('~~~'))) pending.push(async () => {
      try {
        highlight ??= import('highlight.js')
        highlighter = (await highlight).default
        enableHighlight(md)
      } catch {
        // 高亮失败仍显示转义代码；下次文本变化时允许重试，不触发无进展的渲染循环。
        highlight = undefined
      }
    })
    for (const token of tokens) {
      let depth = 0
      for (const child of token.children ?? []) {
        if (child.type === 'link_open') depth++
        if (child.type === 'link_close') depth--
        if (child.type !== 'image') continue
        const raw = String(child.attrGet('src') ?? '').trim()
        if (/^data:image\//i.test(raw)) continue
        const path = isProtocolLessImageSource(raw) ? decodeLoose(raw) : raw
        const resolved = resolveFileReference(path, options.cwd)
        if (resolved.kind === 'remote') {
          if (!options.allowRemoteImages) replaceTokenWithHtml(child, imageLinkHtml(imageLabel(child.content, resolved.url), resolved.url, depth > 0))
        } else {
          localImages ??= new Map()
          const placeholder = imageUnavailableHtml(imageLabel(child.content, path)), cached = resolved.kind === 'local' ? localImages.get(resolved.path) : null
          if (cached) { child.attrSet('src', cached); continue }
          if (resolved.kind !== 'local' || cached === null) { replaceTokenWithHtml(child, placeholder); continue }
          const original = { ...child }, imageCache = localImages
          // 读到之前不占位，也不能让未解析的本机路径触发浏览器请求；读不到才换成「图片无法显示」。
          replaceTokenWithHtml(child, '')
          pending.push(async () => {
            const url = await options.readImage(resolved.path).catch(() => undefined), image = url?.startsWith('data:image/') ? url : null
            imageCache.set(resolved.path, image)
            if (image) { Object.assign(child, original); child.attrSet('src', image) } else replaceTokenWithHtml(child, placeholder)
          })
        }
      }
    }
    const lines = source.split(/\r?\n/)
    // 块的输出只由它自己的源文本决定时才能按块复用：本机图片要异步读取，正文里的全局 TeX 宏会跨块生效；
    // 引用式链接的定义可能写在别的块里，所以全部定义也进键。
    const reusable = !source.includes('![') && !source.includes('\\gdef') && !source.includes('\\global')
    const references = (env as { references?: unknown }).references
    function renderNodes() {
      const nodes: MarkdownNode[] = [], buffered: Token[] = [], used = new Set<string>()
      // 高亮器可能在两次 renderNodes 之间加载好（resolve），键按渲染时的状态取。
      const prefix = reusable
        ? `${renderScope()}${references === undefined ? '' : JSON.stringify(references)}\0`
        : null
      /** 渲染一个顶层块；块的源文本没变时直接取上次的结果。分块清洗与整组清洗等价：每块都是完整闭合的片段。 */
      const renderBlock = (block: Token[]) => {
        const map = block[0]?.map, key = prefix !== null && map ? prefix + lines.slice(map[0], map[1]).join('\n') : null
        const hit = key === null ? undefined : blockHtml.get(key)
        if (key !== null) used.add(key)
        if (hit !== undefined) return hit
        const html = DOMPurify.sanitize(md.renderer.render(block, md.options, env))
        if (key !== null) blockHtml.set(key, html)
        return html
      }
      const usedKeys = new Set<string>()
      const uniqueKey = (base: string) => {
        if (!usedKeys.has(base)) { usedKeys.add(base); return base }
        let suffix = 1
        while (usedKeys.has(`${base}:${suffix}`)) suffix++
        const key = `${base}:${suffix}`
        usedKeys.add(key)
        return key
      }
      /** 渲染单个顶层块为独立 keyed 节点：流式增量时前面已定稿块命中缓存并保持节点 key 与 DOM 引用稳定，仅末尾增长块更新。 */
      const pushBlock = (block: Token[]) => {
        const first = block[0]
        if (!first) return
        // 流式未闭合的非 math 代码块推迟到闭合或流结束后再做语法高亮与清洗：fence 渲染器对所有动态字段均已做 escapeHtml，
        // 避免长代码块每帧重复跑 O(N) hljs.highlight + DOMPurify.sanitize。
        const streamingUnclosedFence =
          block.length === 1 &&
          options.streaming === true &&
          first.type === 'fence' &&
          first.level === 0 &&
          first.info.trim() !== 'math' &&
          !hasClosingFence(first, lines)
        const html = streamingUnclosedFence
          ? md.renderer.render(block, md.options, { ...env, skipHighlight: true })
          : renderBlock(block)
        if (!html) return
        nodes.push({ type: 'html', key: uniqueKey('html:'+String(first.map?.[0] ?? nodes.length)), html })
      }
      let cards = 0
      const flush = () => {
        if (!buffered.length) return
        let start = 0, depth = 0
        for (let index = 0; index < buffered.length; index++) {
          depth += buffered[index]!.nesting
          if (depth !== 0) continue
          pushBlock(buffered.slice(start, index + 1))
          start = index + 1
        }
        if (start < buffered.length) pushBlock(buffered.slice(start))
        buffered.length = 0
      }
      for (const token of tokens) {
        // 只有顶层且已闭合的围栏交给插件；流式半块、列表内代码和 math 仍由原渲染器处理。
        if (token.type === 'fence' && token.level === 0 && token.info !== 'math' && hasClosingFence(token, lines)) {
          // 行情卡片先于功能代码块识别；参数写坏或超出张数时仍是普通代码块，原文可读。
          const params = options.stockCards && token.info === 'stock-card' && cards < MAX_STOCK_CARDS ? parseStockCard(token.content) : null
          if (params) {
            flush()
            nodes.push({ type: 'stock-card', key: uniqueKey(`stock-card:${token.map?.[0] ?? cards}:${params.instrumentType}:${params.symbol}:${params.interval}`), params, cardIndex: cards })
            cards++
            continue
          }
          flush()
          nodes.push({ type: 'fence', key: uniqueKey('fence:'+String(token.map?.[0] ?? nodes.length)), lang: token.info.trim(), content: token.content, html: renderBlock([token]) })
        } else buffered.push(token)
      }
      flush()
      for (const key of blockHtml.keys()) if (!used.has(key)) blockHtml.delete(key)
      return nodes
    }
    const nodes = renderNodes()
    if (cacheKey && !pending.length) setCachedNodes(cacheKey, nodes)
    return { nodes, ...(pending.length ? { resolve: async () => { await Promise.all(pending.map(task => task())); return renderNodes() } } : {}) }
  }
  return {
    prepare,
    /** 非组件调用者仍可一次等待全部资源；与界面共用同一份解析和清洗规则。 */
    async render(source: string, options: MarkdownOptions): Promise<MarkdownNode[]> {
      const document = prepare(source, options)
      return document.resolve ? document.resolve() : document.nodes
    },
  }
}
