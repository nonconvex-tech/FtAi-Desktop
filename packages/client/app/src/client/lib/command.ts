/**
 * 命令解析：剥掉 shell 调用外壳（如 `$ /bin/zsh -lc 'xxx'`）取实际命令，
 * 并推断 shell 类型用于代码块语法高亮。
 *
 * 后端 commandExecution 的 command 字段通常是「[/path/]shell -lc '实际命令'」格式，
 * 展示时只需给用户看引号里的实际命令；代码块高亮按 shell 类型选语言。
 */

/** 已解析的 shell 调用 */
export interface ParsedCommand {
  /** 剥壳后的实际命令内容；非 shell 调用格式时为原始命令 */
  command: string;
  /** 识别到的 shell 名（zsh/bash/sh/powershell…）；未识别为 null */
  shell: string | null;
  /** 是否成功剥掉了 shell 调用外壳 */
  unwrapped: boolean;
}

// 匹配 shell 调用外壳：可选路径前缀 → shell 名 → 剩余（含 flag 与实际命令）
const SHELL_PREFIX = /^(?:\S*\/)?(zsh|bash|sh|fish|dash|ksh|powershell|pwsh)\b\s*(.*)$/;
// -c / -lc flag：其后即实际命令（可能带引号也可能裸命令）
const FLAG_C = /(?:^|\s)-l?c(?=\s)/;

/**
 * 解析命令字符串，剥掉 shell 外壳取实际命令与 shell 类型。
 * 兼容带引号（`/bin/zsh -lc 'date'`）与裸命令（`/bin/zsh -lc date`）两种形式：
 * 锚定 shell 名后取第一个 -c/-lc flag 之后的内容，再剥首尾成对引号。
 */
export function parseCommand(raw: string): ParsedCommand {
  const stripped = raw.trim().replace(/^\$\s*/, "");
  // Windows 可执行文件路径含空格、盘符和反斜杠，旧 Rust 又会给路径加引号；不能按 POSIX 的无空格路径识别。
  // 只剥完整的 -Command/-c 包装，不把 -File、-EncodedCommand 等不同语义猜成脚本。
  const windows = stripped.match(/^(?:"(?:[^"]*[\\/])?(pwsh|powershell)(?:\.exe)?"|'(?:[^']*[\\/])?(pwsh|powershell)(?:\.exe)?'|(?:\S*[\\/])?(pwsh|powershell)(?:\.exe)?)\s+([\s\S]*)$/i);
  if (windows) {
    const shell = (windows[1] ?? windows[2] ?? windows[3]).toLowerCase();
    const body = windows[4].match(/^(?:(?:-NoProfile|-NoLogo|-NonInteractive)\s+)*-(?:Command|c)\s+([\s\S]+)$/i)?.[1];
    if (body !== undefined) {
      const quote = body.match(/^(['"])([\s\S]*)\1$/);
      return { command: (quote?.[2] ?? body).trim(), shell, unwrapped: true };
    }
  }
  const m = stripped.match(SHELL_PREFIX);
  if (!m) return { command: raw, shell: null, unwrapped: false };
  const shell = m[1];
  const rest = m[2];
  const flagIdx = rest.search(FLAG_C);
  if (flagIdx < 0) return { command: raw, shell, unwrapped: false };
  let cmd = rest.slice(flagIdx).replace(/^.*?-l?c\s+/, "");
  // 剥首尾成对引号（外层单/双引号包裹整条命令）
  const q = cmd.match(/^(['"])([\s\S]*)\1$/);
  if (q) cmd = q[2];
  cmd = cmd.trim();
  return { command: cmd || raw, shell, unwrapped: true };
}

/**
 * shell 名 → highlight.js 语言标识。
 * zsh/bash/sh/dash/ksh/fish 统一用 bash（highlight.js common 含 bash，zsh 不在 common，
 * 用 bash 高亮对 zsh 命令足够且一定有高亮）；powershell/pwsh 用 powershell。
 */
export function hljsLangForShell(shell: string | null): string | undefined {
  if (!shell) return undefined;
  const s = shell.toLowerCase();
  if (s === "powershell" || s === "pwsh") return "powershell";
  return "bash";
}
