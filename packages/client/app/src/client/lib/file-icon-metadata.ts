/** 文件类型外观的共享数据，不依赖视图运行时；品牌色沿用原版。 */
export type FileIconName =
  | "IconFile"
  | "IconBook2"
  | "IconFileText"
  | "IconBraces"
  | "IconCode"
  | "IconPalette"
  | "IconTerminal"
  | "IconPhoto"
  | "IconAdjustments"
  | "IconLock"
  | "IconFileCode"
  | "IconDatabase"
  | "IconFileZip"
  | "IconMusic"
  | "IconVideo"
  | "IconTypography";
export interface FileIconMetadata {
  iconName: FileIconName;
  /** Tailwind 文本颜色 class */
  colorClass: string;
}

/** 品牌字母徽章（TS/JS 等官方 logo 本身就是"色块+字母"），品牌色不随主题变化 */
export interface FileBadge {
  text: string;
  bg: string;
  fg: string;
  /** 较长缩写在同一图标槽位内收紧，避免字形溢出徽章。 */
  fontSize?: number;
}

const BADGES_BY_EXTENSION: Record<string, FileBadge> = {
  ts: { text: "TS", bg: "#3178C6", fg: "#FFFFFF" },
  tsx: { text: "TS", bg: "#3178C6", fg: "#FFFFFF" },
  mts: { text: "TS", bg: "#3178C6", fg: "#FFFFFF" },
  cts: { text: "TS", bg: "#3178C6", fg: "#FFFFFF" },
  js: { text: "JS", bg: "#F7DF1E", fg: "#1E1E1E" },
  jsx: { text: "JS", bg: "#F7DF1E", fg: "#1E1E1E" },
  mjs: { text: "JS", bg: "#F7DF1E", fg: "#1E1E1E" },
  cjs: { text: "JS", bg: "#F7DF1E", fg: "#1E1E1E" },
  rs: { text: "RS", bg: "#CE5C2C", fg: "#FFFFFF" },
  py: { text: "PY", bg: "#3776AB", fg: "#FFFFFF" },
  go: { text: "GO", bg: "#00ADD8", fg: "#FFFFFF" },
  pdf: {
    text: "PDF",
    bg: "var(--primary)",
    fg: "var(--primary-foreground)",
    fontSize: 6,
  },
  doc: { text: "W", bg: "var(--primary)", fg: "var(--primary-foreground)" },
  docx: { text: "W", bg: "var(--primary)", fg: "var(--primary-foreground)" },
  xls: { text: "X", bg: "var(--success)", fg: "var(--primary-foreground)" },
  xlsx: { text: "X", bg: "var(--success)", fg: "var(--primary-foreground)" },
  ppt: { text: "P", bg: "var(--primary)", fg: "var(--primary-foreground)" },
  pptx: { text: "P", bg: "var(--primary)", fg: "var(--primary-foreground)" },
};

export function fileBadgeForName(name: string): FileBadge | null {
  return BADGES_BY_EXTENSION[extensionOf(name)] ?? null;
}

/** Vue 单文件组件（.vue）用官方双三角 logo（见 file-icon-html.ts） */
export function isVueFile(name: string): boolean {
  return extensionOf(name) === "vue";
}

function extensionOf(name: string): string {
  // 同时供文件树的 basename 和消息里的完整路径使用，目录名中的点不参与扩展名判定。
  name = name.replace(/\\/g, "/").split("/").pop() ?? name;
  const dotIndex = name.lastIndexOf(".");
  if (dotIndex <= 0) return "";
  return name.slice(dotIndex + 1).toLowerCase();
}

const DEFAULT_ICON: FileIconMetadata = {
  iconName: "IconFile",
  colorClass: "text-muted-foreground",
};

/** 扩展名 → 图标与颜色；只收录常见类型，其余走灰色兜底 */
const ICONS_BY_EXTENSION: Record<string, FileIconMetadata> = {
  md: { iconName: "IconBook2", colorClass: "text-sky-500" },
  mdx: { iconName: "IconBook2", colorClass: "text-sky-500" },
  markdown: { iconName: "IconBook2", colorClass: "text-sky-500" },
  txt: { iconName: "IconFileText", colorClass: "text-muted-foreground" },
  json: { iconName: "IconBraces", colorClass: "text-amber-500" },
  jsonc: { iconName: "IconBraces", colorClass: "text-amber-500" },
  html: { iconName: "IconCode", colorClass: "text-orange-500" },
  htm: { iconName: "IconCode", colorClass: "text-orange-500" },
  css: { iconName: "IconPalette", colorClass: "text-blue-400" },
  scss: { iconName: "IconPalette", colorClass: "text-pink-400" },
  less: { iconName: "IconPalette", colorClass: "text-blue-400" },
  sh: { iconName: "IconTerminal", colorClass: "text-muted-foreground" },
  zsh: { iconName: "IconTerminal", colorClass: "text-muted-foreground" },
  bash: { iconName: "IconTerminal", colorClass: "text-muted-foreground" },
  png: { iconName: "IconPhoto", colorClass: "text-violet-400" },
  jpg: { iconName: "IconPhoto", colorClass: "text-violet-400" },
  jpeg: { iconName: "IconPhoto", colorClass: "text-violet-400" },
  gif: { iconName: "IconPhoto", colorClass: "text-violet-400" },
  webp: { iconName: "IconPhoto", colorClass: "text-violet-400" },
  svg: { iconName: "IconPhoto", colorClass: "text-violet-400" },
  ico: { iconName: "IconPhoto", colorClass: "text-violet-400" },
  yml: { iconName: "IconAdjustments", colorClass: "text-muted-foreground" },
  yaml: { iconName: "IconAdjustments", colorClass: "text-muted-foreground" },
  toml: { iconName: "IconAdjustments", colorClass: "text-muted-foreground" },
  ini: { iconName: "IconAdjustments", colorClass: "text-muted-foreground" },
  lock: { iconName: "IconLock", colorClass: "text-muted-foreground" },
  c: { iconName: "IconFileCode", colorClass: "text-blue-400" },
  cpp: { iconName: "IconFileCode", colorClass: "text-blue-400" },
  java: { iconName: "IconFileCode", colorClass: "text-red-400" },
  csv: { iconName: "IconDatabase", colorClass: "text-success" },
  sql: { iconName: "IconDatabase", colorClass: "text-primary" },
  zip: { iconName: "IconFileZip", colorClass: "text-muted-foreground" },
  mp3: { iconName: "IconMusic", colorClass: "text-primary" },
  mp4: { iconName: "IconVideo", colorClass: "text-primary" },
  ttf: { iconName: "IconTypography", colorClass: "text-muted-foreground" },
};

// 同类扩展名共享图标与颜色，避免别名逐渐出现不一致的视觉。
const EXTENSION_ALIASES: Record<string, string> = {
  avif: "png",
  bmp: "png",
  heic: "png",
  heif: "png",
  tif: "png",
  tiff: "png",
  log: "txt",
  rtf: "txt",
  conf: "toml",
  cfg: "toml",
  env: "toml",
  sass: "scss",
  bat: "sh",
  cmd: "sh",
  ps1: "sh",
  fish: "sh",
  h: "c",
  hpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  cs: "java",
  kt: "java",
  swift: "java",
  rb: "java",
  php: "java",
  rar: "zip",
  "7z": "zip",
  tar: "zip",
  gz: "zip",
  bz2: "zip",
  xz: "zip",
  tgz: "zip",
  wav: "mp3",
  flac: "mp3",
  m4a: "mp3",
  aac: "mp3",
  ogg: "mp3",
  mov: "mp4",
  webm: "mp4",
  avi: "mp4",
  mkv: "mp4",
  sqlite: "sql",
  sqlite3: "sql",
  db: "sql",
  tsv: "csv",
  otf: "ttf",
  woff: "ttf",
  woff2: "ttf",
};

/** 按文件名取彩色图标（无品牌徽章的类型走这里） */
export function fileIconMetadata(name: string): FileIconMetadata {
  const extension = extensionOf(name);
  if (!extension) return DEFAULT_ICON;
  return (
    ICONS_BY_EXTENSION[EXTENSION_ALIASES[extension] ?? extension] ??
    DEFAULT_ICON
  );
}
