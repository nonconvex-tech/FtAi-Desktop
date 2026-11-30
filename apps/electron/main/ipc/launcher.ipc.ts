import { shell, app } from "electron";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import {
  launcherIpc,
  type FileOpenTarget,
  type WebOpenTarget,
  type WebResource,
  type WorkspaceOpenTarget,
  type WorkspaceOpenTargetKind,
} from "@shared/ipc/launcher";
import {
  isAnyImageFilePath,
  isAudioFilePath,
  isVideoFilePath,
  prefersNativeOpenTarget,
} from "@shared/local-media";
import { IpcError } from "@shared/ipc/result";
import { handle } from "./handle";

const execFileAsync = promisify(execFile);

/** 会话产物卡认可的文档类型 */
export const DOCUMENT_EXTENSIONS = ["doc", "docx", "xls", "xlsx", "ppt", "pptx", "pdf", "html", "htm"] as const;

interface AppCandidateSpec {
  id: string;
  label: string;
  kind: WorkspaceOpenTargetKind;
  /**
   * 该程序真正能打开的文档扩展名。文档"打开方式"按它过滤：
   * 不声明就等于对所有文档都列出来，于是 pptx 会推荐只能看 PDF 的预览、
   * 演示文稿里冒出表格软件——列表看着长，可用项一个没有。
   * 仅文档候选需要；工作区/浏览器候选不使用此字段。
   */
  documentExtensions?: readonly string[];
  macBundleIds?: string[];
  macAppNames?: string[];
  winPaths?: string[];
  linuxExecs?: string[];
}

/** 常用工作区与编辑器候选配置 */
const WORKSPACE_APP_SPECS: AppCandidateSpec[] = [
  {
    id: "vscode",
    label: "Visual Studio Code",
    kind: "editor",
    macBundleIds: ["com.microsoft.VSCode"],
    macAppNames: ["Visual Studio Code.app", "Code.app"],
    winPaths: [
      `${process.env.LOCALAPPDATA || ""}\\Programs\\Microsoft VS Code\\Code.exe`,
      `${process.env.ProgramFiles || ""}\\Microsoft VS Code\\Code.exe`,
      `${process.env["ProgramFiles(x86)"] || ""}\\Microsoft VS Code\\Code.exe`,
    ],
    linuxExecs: ["code"],
  },
  {
    id: "cursor",
    label: "Cursor",
    kind: "editor",
    macBundleIds: ["com.todesktop.230313mzl4w4u92"],
    macAppNames: ["Cursor.app"],
    winPaths: [`${process.env.LOCALAPPDATA || ""}\\Programs\\cursor\\Cursor.exe`],
    linuxExecs: ["cursor"],
  },
  {
    id: "windsurf",
    label: "Windsurf",
    kind: "editor",
    macBundleIds: ["com.exafunction.windsurf"],
    macAppNames: ["Windsurf.app"],
    winPaths: [`${process.env.LOCALAPPDATA || ""}\\Programs\\windsurf\\Windsurf.exe`],
    linuxExecs: ["windsurf"],
  },
  {
    id: "zed",
    label: "Zed",
    kind: "editor",
    macBundleIds: ["dev.zed.Zed"],
    macAppNames: ["Zed.app", "Zed Preview.app"],
    winPaths: [`${process.env.LOCALAPPDATA || ""}\\Programs\\Zed\\zed.exe`],
    linuxExecs: ["zed"],
  },
  {
    id: "xcode",
    label: "Xcode",
    kind: "editor",
    macBundleIds: ["com.apple.dt.Xcode"],
    macAppNames: ["Xcode.app"],
  },
  {
    id: "sublime-text",
    label: "Sublime Text",
    kind: "editor",
    macBundleIds: ["com.sublimetext.4", "com.sublimetext.3"],
    macAppNames: ["Sublime Text.app"],
    winPaths: [
      `${process.env.ProgramFiles || ""}\\Sublime Text\\sublime_text.exe`,
      `${process.env.ProgramFiles || ""}\\Sublime Text 3\\sublime_text.exe`,
    ],
    linuxExecs: ["subl"],
  },
  {
    id: "intellij",
    label: "IntelliJ IDEA",
    kind: "editor",
    macBundleIds: ["com.jetbrains.intellij", "com.jetbrains.intellij.ce"],
    macAppNames: ["IntelliJ IDEA.app", "IntelliJ IDEA CE.app", "IntelliJ IDEA Ultimate.app"],
    winPaths: [
      `${process.env.ProgramFiles || ""}\\JetBrains\\IntelliJ IDEA\\bin\\idea64.exe`,
      `${process.env.ProgramFiles || ""}\\JetBrains\\IntelliJ IDEA Community Edition\\bin\\idea64.exe`,
    ],
    linuxExecs: ["idea"],
  },
  {
    id: "pycharm",
    label: "PyCharm",
    kind: "editor",
    macBundleIds: ["com.jetbrains.pycharm", "com.jetbrains.pycharm.ce"],
    macAppNames: ["PyCharm.app", "PyCharm CE.app", "PyCharm Professional.app"],
    winPaths: [
      `${process.env.ProgramFiles || ""}\\JetBrains\\PyCharm\\bin\\pycharm64.exe`,
      `${process.env.ProgramFiles || ""}\\JetBrains\\PyCharm Community Edition\\bin\\pycharm64.exe`,
    ],
    linuxExecs: ["pycharm"],
  },
  {
    id: "webstorm",
    label: "WebStorm",
    kind: "editor",
    macBundleIds: ["com.jetbrains.webstorm"],
    macAppNames: ["WebStorm.app"],
    winPaths: [`${process.env.ProgramFiles || ""}\\JetBrains\\WebStorm\\bin\\webstorm64.exe`],
    linuxExecs: ["webstorm"],
  },
  {
    id: "goland",
    label: "GoLand",
    kind: "editor",
    macBundleIds: ["com.jetbrains.goland"],
    macAppNames: ["GoLand.app"],
    winPaths: [`${process.env.ProgramFiles || ""}\\JetBrains\\GoLand\\bin\\goland64.exe`],
    linuxExecs: ["goland"],
  },
  {
    id: "terminal",
    label: "Terminal",
    kind: "terminal",
    macBundleIds: ["com.apple.Terminal"],
    macAppNames: ["Terminal.app"],
    winPaths: [
      `${process.env.LOCALAPPDATA || ""}\\Microsoft\\WindowsApps\\wt.exe`,
      `${process.env.SystemRoot || "C:\\Windows"}\\System32\\cmd.exe`,
    ],
    linuxExecs: ["gnome-terminal", "xterm"],
  },
  {
    id: "iterm",
    label: "iTerm2",
    kind: "terminal",
    macBundleIds: ["com.googlecode.iterm2"],
    macAppNames: ["iTerm.app", "iTerm2.app"],
  },
  {
    id: "warp",
    label: "Warp",
    kind: "terminal",
    macBundleIds: ["dev.warp.Warp-Stable", "dev.warp.Warp-Preview"],
    macAppNames: ["Warp.app"],
  },
  {
    id: "ghostty",
    label: "Ghostty",
    kind: "terminal",
    macBundleIds: ["com.mitchellh.ghostty"],
    macAppNames: ["Ghostty.app"],
  },
  {
    id: "wezterm",
    label: "WezTerm",
    kind: "terminal",
    macBundleIds: ["com.github.wez.wezterm"],
    macAppNames: ["WezTerm.app"],
    linuxExecs: ["wezterm"],
  },
  {
    id: "kitty",
    label: "kitty",
    kind: "terminal",
    macBundleIds: ["net.kovidgoyal.kitty"],
    macAppNames: ["kitty.app", "Kitty.app"],
    linuxExecs: ["kitty"],
  },
  {
    id: "alacritty",
    label: "Alacritty",
    kind: "terminal",
    macBundleIds: ["org.alacritty"],
    macAppNames: ["Alacritty.app"],
    linuxExecs: ["alacritty"],
  },
];

interface BrowserSpec {
  id: string;
  label: string;
  macBundleIds: string[];
  macAppNames: string[];
  winPaths?: string[];
  linuxExecs?: string[];
}

/** 常用 Web 浏览器候选配置 */
const BROWSER_SPECS: BrowserSpec[] = [
  {
    id: "com.apple.Safari",
    label: "Safari",
    macBundleIds: ["com.apple.Safari"],
    macAppNames: ["Safari.app"],
  },
  {
    id: "com.google.Chrome",
    label: "Google Chrome",
    macBundleIds: ["com.google.Chrome"],
    macAppNames: ["Google Chrome.app"],
    winPaths: [
      `${process.env.ProgramFiles || ""}\\Google\\Chrome\\Application\\chrome.exe`,
      `${process.env["ProgramFiles(x86)"] || ""}\\Google\\Chrome\\Application\\chrome.exe`,
      `${process.env.LOCALAPPDATA || ""}\\Google\\Chrome\\Application\\chrome.exe`,
    ],
    linuxExecs: ["google-chrome", "chromium-browser"],
  },
  {
    id: "com.microsoft.edgemac",
    label: "Microsoft Edge",
    macBundleIds: ["com.microsoft.edgemac"],
    macAppNames: ["Microsoft Edge.app"],
    winPaths: [
      `${process.env["ProgramFiles(x86)"] || ""}\\Microsoft\\Edge\\Application\\msedge.exe`,
      `${process.env.ProgramFiles || ""}\\Microsoft\\Edge\\Application\\msedge.exe`,
    ],
    linuxExecs: ["microsoft-edge"],
  },
  {
    id: "org.mozilla.firefox",
    label: "Firefox",
    macBundleIds: ["org.mozilla.firefox"],
    macAppNames: ["Firefox.app"],
    winPaths: [
      `${process.env.ProgramFiles || ""}\\Mozilla Firefox\\firefox.exe`,
      `${process.env["ProgramFiles(x86)"] || ""}\\Mozilla Firefox\\firefox.exe`,
    ],
    linuxExecs: ["firefox"],
  },
  {
    id: "com.brave.Browser",
    label: "Brave Browser",
    macBundleIds: ["com.brave.Browser"],
    macAppNames: ["Brave Browser.app"],
    winPaths: [`${process.env.LOCALAPPDATA || ""}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`],
    linuxExecs: ["brave-browser"],
  },
  {
    id: "company.thebrowser.Browser",
    label: "Arc",
    macBundleIds: ["company.thebrowser.Browser"],
    macAppNames: ["Arc.app"],
    winPaths: [`${process.env.LOCALAPPDATA || ""}\\Programs\\Arc\\Arc.exe`],
  },
  {
    id: "com.operasoftware.Opera",
    label: "Opera",
    macBundleIds: ["com.operasoftware.Opera"],
    macAppNames: ["Opera.app"],
    winPaths: [`${process.env.LOCALAPPDATA || ""}\\Programs\\Opera\\launcher.exe`],
    linuxExecs: ["opera"],
  },
];

/**
 * 常用文档处理软件候选配置。
 * documentExtensions 决定它会出现在哪些文档的"打开方式"里。
 */
const DOC_APP_SPECS: AppCandidateSpec[] = [
  {
    id: "com.apple.Preview",
    label: "Preview",
    kind: "application",
    // 预览只认 PDF：把 Office 交给它会打开一个空窗口或直接报错。
    documentExtensions: ["pdf"],
    macBundleIds: ["com.apple.Preview"],
    macAppNames: ["Preview.app"],
  },
  {
    id: "com.apple.Keynote",
    label: "Keynote",
    kind: "application",
    documentExtensions: ["ppt", "pptx"],
    macBundleIds: ["com.apple.iWork.Keynote"],
    macAppNames: ["Keynote.app"],
  },
  {
    id: "com.apple.Pages",
    label: "Pages",
    kind: "application",
    documentExtensions: ["doc", "docx"],
    macBundleIds: ["com.apple.iWork.Pages"],
    macAppNames: ["Pages.app"],
  },
  {
    id: "com.apple.Numbers",
    label: "Numbers",
    kind: "application",
    documentExtensions: ["xls", "xlsx"],
    macBundleIds: ["com.apple.iWork.Numbers"],
    macAppNames: ["Numbers.app"],
  },
  {
    id: "com.microsoft.Word",
    label: "Microsoft Word",
    kind: "application",
    documentExtensions: ["doc", "docx"],
    macBundleIds: ["com.microsoft.Word"],
    macAppNames: ["Microsoft Word.app"],
    winPaths: [
      `${process.env.ProgramFiles || ""}\\Microsoft Office\\root\\Office16\\WINWORD.EXE`,
      `${process.env["ProgramFiles(x86)"] || ""}\\Microsoft Office\\root\\Office16\\WINWORD.EXE`,
    ],
  },
  {
    id: "com.microsoft.Excel",
    label: "Microsoft Excel",
    kind: "application",
    documentExtensions: ["xls", "xlsx"],
    macBundleIds: ["com.microsoft.Excel"],
    macAppNames: ["Microsoft Excel.app"],
    winPaths: [
      `${process.env.ProgramFiles || ""}\\Microsoft Office\\root\\Office16\\EXCEL.EXE`,
      `${process.env["ProgramFiles(x86)"] || ""}\\Microsoft Office\\root\\Office16\\EXCEL.EXE`,
    ],
  },
  {
    id: "com.microsoft.Powerpoint",
    label: "Microsoft PowerPoint",
    kind: "application",
    documentExtensions: ["ppt", "pptx"],
    macBundleIds: ["com.microsoft.Powerpoint"],
    macAppNames: ["Microsoft PowerPoint.app"],
    winPaths: [
      `${process.env.ProgramFiles || ""}\\Microsoft Office\\root\\Office16\\POWERPNT.EXE`,
      `${process.env["ProgramFiles(x86)"] || ""}\\Microsoft Office\\root\\Office16\\POWERPNT.EXE`,
    ],
  },
  {
    id: "org.libreoffice.script",
    label: "LibreOffice",
    kind: "application",
    documentExtensions: ["doc", "docx", "xls", "xlsx", "ppt", "pptx", "pdf"],
    macBundleIds: ["org.libreoffice.script"],
    macAppNames: ["LibreOffice.app"],
    winPaths: [
      `${process.env.ProgramFiles || ""}\\LibreOffice\\program\\soffice.exe`,
    ],
    linuxExecs: ["libreoffice", "soffice"],
  },
  {
    id: "com.kingsoft.wpsoffice.mac",
    label: "WPS Office",
    kind: "application",
    documentExtensions: ["doc", "docx", "xls", "xlsx", "ppt", "pptx", "pdf"],
    macBundleIds: ["com.kingsoft.wpsoffice.mac"],
    macAppNames: ["wpsoffice.app", "WPS Office.app"],
    winPaths: [
      `${process.env.LOCALAPPDATA || ""}\\Kingsoft\\WPS Office\\ksolaunch.exe`,
      `${process.env.ProgramFiles || ""}\\Kingsoft\\WPS Office\\ksolaunch.exe`,
    ],
  },
];

/** macOS 应用标准检索目录 */
const MAC_APP_SEARCH_DIRS = [
  "/Applications",
  path.join(os.homedir(), "Applications"),
  "/System/Applications",
  "/System/Applications/Utilities",
  "/Applications/Utilities",
  "/System/Library/CoreServices",
];

/** 内存缓存已解析应用图标 Data URL，避免重复调用系统底层开销 */
const appIconCache = new Map<string, string>();

/**
 * 从 macOS 应用程序 Bundle 中解析主图标 .icns 文件路径
 */
export function findMacAppIcnsPath(appBundlePath: string): string | null {
  if (!appBundlePath || !appBundlePath.endsWith(".app")) return null;
  const resourcesDir = path.join(appBundlePath, "Contents", "Resources");
  if (!fs.existsSync(resourcesDir)) return null;

  // 1. 优先读取 Contents/Info.plist 中的 CFBundleIconFile / CFBundleIconName
  const infoPlist = path.join(appBundlePath, "Contents", "Info.plist");
  if (fs.existsSync(infoPlist)) {
    try {
      const plistContent = fs.readFileSync(infoPlist, "utf8");
      const matchFile = plistContent.match(/<key>CFBundleIconFile<\/key>\s*<string>([^<]+)<\/string>/);
      if (matchFile && matchFile[1]) {
        let iconName = matchFile[1].trim();
        if (!iconName.endsWith(".icns")) iconName += ".icns";
        const candidate = path.join(resourcesDir, iconName);
        if (fs.existsSync(candidate)) return candidate;
      }
      const matchName = plistContent.match(/<key>CFBundleIconName<\/key>\s*<string>([^<]+)<\/string>/);
      if (matchName && matchName[1]) {
        let iconName = matchName[1].trim();
        if (!iconName.endsWith(".icns")) iconName += ".icns";
        const candidate = path.join(resourcesDir, iconName);
        if (fs.existsSync(candidate)) return candidate;
      }
    } catch {
      // 忽略 plist 解析异常
    }
  }

  // 2. 在 Resources 目录下遍历 .icns 文件兜底
  try {
    const files = fs.readdirSync(resourcesDir);
    const icnsFiles = files.filter((f) => f.endsWith(".icns"));
    if (icnsFiles.length === 1) {
      return path.join(resourcesDir, icnsFiles[0]);
    }
    const preferredNames = [
      "AppIcon.icns",
      "app.icns",
      "icon.icns",
      "application.icns",
      "Finder.icns",
      "Code.icns",
      "Cursor.icns",
      "Zed.icns",
      "Terminal.icns",
      "idea.icns",
      "webstorm.icns",
      "pycharm.icns",
      "goland.icns",
    ];
    for (const name of preferredNames) {
      if (icnsFiles.includes(name)) {
        return path.join(resourcesDir, name);
      }
    }
    if (icnsFiles.length > 0) {
      return path.join(resourcesDir, icnsFiles[0]);
    }
  } catch {
    // 忽略
  }

  return null;
}

/**
 * 使用 macOS 系统自带的 sips 工具将 .icns 图标转换为 64x64 PNG Base64 Data URL
 */
export async function extractMacIcnsDataUrl(icnsPath: string): Promise<string | null> {
  if (!fs.existsSync(icnsPath)) return null;
  const tmpOut = path.join(os.tmpdir(), `ftai-icon-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`);
  try {
    await execFileAsync("sips", ["-s", "format", "png", icnsPath, "--out", tmpOut, "-Z", "64"]);
    if (fs.existsSync(tmpOut)) {
      const buf = await fs.promises.readFile(tmpOut);
      if (buf && buf.length > 0) {
        return `data:image/png;base64,${buf.toString("base64")}`;
      }
    }
  } catch {
    // 忽略 sips 转换异常
  } finally {
    try {
      if (fs.existsSync(tmpOut)) {
        await fs.promises.unlink(tmpOut);
      }
    } catch {
      // 忽略清理临时文件异常
    }
  }
  return null;
}

/**
 * 提取指定应用或文件的系统原生高清图标并转换为 base64 Data URL
 */
export async function getApplicationIconDataUrl(appPath: string): Promise<string | undefined> {
  if (!appPath) return undefined;
  const cached = appIconCache.get(appPath);
  if (cached !== undefined) return cached;

  // macOS 平台优先从 .app Bundle 的 .icns 中精准提取真实图标
  if (process.platform === "darwin" && appPath.endsWith(".app")) {
    const icnsPath = findMacAppIcnsPath(appPath);
    if (icnsPath) {
      const dataUrl = await extractMacIcnsDataUrl(icnsPath);
      if (dataUrl) {
        appIconCache.set(appPath, dataUrl);
        return dataUrl;
      }
    }
  }

  // Windows / Linux / 回退方案：使用 Electron app.getFileIcon
  try {
    if (app && typeof app.getFileIcon === "function") {
      const nativeImg = await app.getFileIcon(appPath, { size: "normal" });
      if (nativeImg && !nativeImg.isEmpty()) {
        const pngBuf = nativeImg.toPNG();
        // 过滤掉 macOS 上的 1181 字节通用占位空白线框图
        if (pngBuf.length > 0 && !(process.platform === "darwin" && pngBuf.length === 1181)) {
          const dataUrl = nativeImg.toDataURL();
          if (dataUrl && dataUrl.startsWith("data:image/png;base64,")) {
            appIconCache.set(appPath, dataUrl);
            return dataUrl;
          }
        }
      }
    }
  } catch {
    // 提取失败时静默回退
  }
  return undefined;
}

/** 探测 macOS 应用程序绝对路径 */
export function resolveMacAppPath(spec: { macAppNames?: string[]; macBundleIds?: string[] }): string | null {
  if (process.platform !== "darwin") return null;

  if (spec.macAppNames) {
    for (const appName of spec.macAppNames) {
      for (const dir of MAC_APP_SEARCH_DIRS) {
        const fullPath = path.join(dir, appName);
        if (fs.existsSync(fullPath)) {
          return fullPath;
        }
      }
    }
  }

  if (spec.macBundleIds && spec.macBundleIds.length > 0) {
    for (const bundleId of spec.macBundleIds) {
      try {
        const out = execFileSync("mdfind", [`kMDItemCFBundleIdentifier == '${bundleId}'`], {
          encoding: "utf8",
          timeout: 1000,
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        if (out) {
          const firstLine = out.split("\n")[0].trim();
          if (firstLine && fs.existsSync(firstLine)) {
            return firstLine;
          }
        }
      } catch {
        // 忽略 mdfind 异常
      }
    }
  }

  return null;
}

/** 探测 Windows 应用程序绝对路径 */
export function resolveWinAppPath(spec: { winPaths?: string[] }): string | null {
  if (process.platform !== "win32" || !spec.winPaths) return null;
  for (const winPath of spec.winPaths) {
    if (winPath && fs.existsSync(winPath)) {
      return winPath;
    }
  }
  return null;
}

/** 探测 Linux 应用程序绝对路径 */
export function resolveLinuxAppPath(spec: { linuxExecs?: string[] }): string | null {
  if (process.platform === "darwin" || process.platform === "win32" || !spec.linuxExecs) return null;
  for (const execName of spec.linuxExecs) {
    try {
      const out = execFileSync("which", [execName], {
        encoding: "utf8",
        timeout: 1000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (out && fs.existsSync(out)) {
        return out;
      }
    } catch {
      // 忽略
    }
  }
  return null;
}

/** 统一获取应用候选绝对路径 */
export function resolveAppPath(spec: {
  macAppNames?: string[];
  macBundleIds?: string[];
  winPaths?: string[];
  linuxExecs?: string[];
}): string | null {
  if (process.platform === "darwin") return resolveMacAppPath(spec);
  if (process.platform === "win32") return resolveWinAppPath(spec);
  return resolveLinuxAppPath(spec);
}

/** 检查应用是否在当前系统已安装 */
export function isAppInstalled(spec: {
  macAppNames?: string[];
  macBundleIds?: string[];
  winPaths?: string[];
  linuxExecs?: string[];
}): boolean {
  if (process.platform === "darwin") return Boolean(resolveMacAppPath(spec));
  if (process.platform === "win32") return Boolean(resolveWinAppPath(spec));
  if (process.platform === "linux") {
    return spec.linuxExecs ? Boolean(resolveLinuxAppPath(spec)) : true;
  }
  return true;
}

/** 校验工作区目录路径合法性 */
export function validateWorkspaceDirectory(targetPath: string): void {
  if (!targetPath || typeof targetPath !== "string" || !path.isAbsolute(targetPath)) {
    throw new IpcError("invalid_path");
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(targetPath);
  } catch (error: any) {
    if (error?.code === "ENOENT") {
      throw new IpcError("path_not_found");
    }
    throw new IpcError("path_inaccessible");
  }

  if (!stat.isDirectory()) {
    throw new IpcError("not_directory");
  }
}

/** 校验普通文件路径合法性 */
export function validateExistingFile(targetPath: string): void {
  if (!targetPath || typeof targetPath !== "string" || !path.isAbsolute(targetPath)) {
    throw new IpcError("invalid_path");
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(targetPath);
  } catch (error: any) {
    if (error?.code === "ENOENT") {
      throw new IpcError("path_not_found");
    }
    throw new IpcError("path_inaccessible");
  }

  if (!stat.isFile()) {
    throw new IpcError("unsupported_path_type");
  }
}

/** 校验文档产物文件扩展名 */
export function validateDocumentFile(targetPath: string): void {
  validateExistingFile(targetPath);
  const ext = path.extname(targetPath).toLowerCase().replace(/^\./, "");
  if (!DOCUMENT_EXTENSIONS.includes(ext as any)) {
    throw new IpcError("unsupported_path_type");
  }
}

/** 校验 Web 资源（URL 或 HTML 文件） */
export function validateWebResource(payload: WebResource): void {
  if (!payload || typeof payload !== "object") {
    throw new IpcError("invalid_url");
  }

  if (payload.kind === "url") {
    try {
      const parsed = new URL(payload.value);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new IpcError("unsupported_protocol");
      }
    } catch (err) {
      if (err instanceof IpcError) throw err;
      throw new IpcError("invalid_url");
    }
  } else if (payload.kind === "path") {
    validateExistingFile(payload.value);
    const ext = path.extname(payload.value).toLowerCase().replace(/^\./, "");
    if (ext !== "html" && ext !== "htm") {
      throw new IpcError("unsupported_path_type");
    }
  } else {
    throw new IpcError("invalid_url");
  }
}

/**
 * 探测可用工作区目标 (STUB-08)
 */
export async function listWorkspaceOpenTargets(): Promise<WorkspaceOpenTarget[]> {
  const isMac = process.platform === "darwin";
  const isWin = process.platform === "win32";

  const fileManagerSpec: AppCandidateSpec = {
    id: isWin ? "explorer" : isMac ? "finder" : "fileManager",
    label: isWin ? "File Explorer" : isMac ? "Finder" : "File Manager",
    kind: "fileManager",
    macAppNames: ["Finder.app"],
    winPaths: [path.join(process.env.SystemRoot || "C:\\Windows", "explorer.exe")],
  };

  const fileManagerPath = resolveAppPath(fileManagerSpec);
  const fileManagerIcon = fileManagerPath ? await getApplicationIconDataUrl(fileManagerPath) : undefined;

  const targets: WorkspaceOpenTarget[] = [
    {
      id: fileManagerSpec.id,
      label: fileManagerSpec.label,
      kind: "fileManager",
      icon: fileManagerIcon,
      isDefault: true,
    },
  ];

  for (const spec of WORKSPACE_APP_SPECS) {
    const appPath = resolveAppPath(spec);
    const installed = appPath !== null || (process.platform !== "darwin" && process.platform !== "win32");
    if (installed) {
      const icon = appPath ? await getApplicationIconDataUrl(appPath) : undefined;
      targets.push({
        id: spec.id,
        label: spec.label,
        kind: spec.kind,
        icon,
        isDefault: false,
      });
    }
  }

  return targets;
}

/**
 * 打开工作区目录 (STUB-08 / ftai_workspace_open)
 */
export async function openWorkspaceTarget(targetPath: string, targetId: string): Promise<void> {
  validateWorkspaceDirectory(targetPath);

  if (targetId === "finder" || targetId === "explorer" || targetId === "fileManager") {
    await shell.openPath(targetPath);
    return;
  }

  const spec = WORKSPACE_APP_SPECS.find((s) => s.id === targetId);
  if (process.platform === "darwin") {
    try {
      if (targetId === "ghostty") {
        await execFileAsync("open", ["-a", "Ghostty", "--args", `--working-directory=${targetPath}`]);
        return;
      }
      if (targetId === "kitty") {
        await execFileAsync("open", ["-a", "kitty", "--args", "--directory", targetPath]);
        return;
      }
      if (targetId === "wezterm") {
        await execFileAsync("open", ["-a", "WezTerm", "--args", "start", "--cwd", targetPath]);
        return;
      }
      if (targetId === "alacritty") {
        await execFileAsync("open", ["-a", "Alacritty", "--args", "--working-directory", targetPath]);
        return;
      }
      if (targetId === "warp") {
        try {
          await execFileAsync("open", [`warp://action/new_tab?path=${encodeURIComponent(targetPath)}`]);
          return;
        } catch {
          await execFileAsync("open", ["-a", "Warp", targetPath]);
          return;
        }
      }
      if (spec?.macBundleIds?.[0]) {
        await execFileAsync("open", ["-b", spec.macBundleIds[0], targetPath]);
        return;
      }
      if (spec?.macAppNames?.[0]) {
        await execFileAsync("open", ["-a", spec.macAppNames[0], targetPath]);
        return;
      }
      await execFileAsync("open", ["-a", targetId, targetPath]);
    } catch {
      throw new IpcError("open_failed");
    }
  } else if (process.platform === "win32") {
    const validWinPath = spec?.winPaths?.find((p) => fs.existsSync(p));
    if (validWinPath) {
      try {
        await execFileAsync(validWinPath, [targetPath]);
        return;
      } catch {
        // 回退
      }
    }
    const opened = await shell.openPath(targetPath);
    if (opened) throw new IpcError("open_failed");
  } else {
    const opened = await shell.openPath(targetPath);
    if (opened) throw new IpcError("open_failed");
  }
}

/** 媒体文件常用原生播放器/查看器候选（避免对视频/音频/图片推荐代码编辑器）。 */
const NATIVE_MEDIA_APP_SPECS: (AppCandidateSpec & { match: (targetPath: string) => boolean })[] = [
  {
    id: "quicktime",
    label: "QuickTime Player",
    kind: "application",
    macBundleIds: ["com.apple.QuickTimePlayerX"],
    macAppNames: ["QuickTime Player.app"],
    match: (p) => isVideoFilePath(p) || isAudioFilePath(p),
  },
  {
    id: "iina",
    label: "IINA",
    kind: "application",
    macBundleIds: ["com.colliderli.iina"],
    macAppNames: ["IINA.app"],
    match: (p) => isVideoFilePath(p) || isAudioFilePath(p),
  },
  {
    id: "vlc",
    label: "VLC",
    kind: "application",
    macBundleIds: ["org.videolan.vlc"],
    macAppNames: ["VLC.app"],
    winPaths: [
      `${process.env.ProgramFiles || "C:\\Program Files"}\\VideoLAN\\VLC\\vlc.exe`,
      `${process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)"}\\VideoLAN\\VLC\\vlc.exe`,
    ],
    linuxExecs: ["vlc"],
    match: (p) => isVideoFilePath(p) || isAudioFilePath(p),
  },
  {
    id: "preview",
    label: "Preview",
    kind: "application",
    macBundleIds: ["com.apple.Preview"],
    macAppNames: ["Preview.app"],
    match: (p) => isAnyImageFilePath(p),
  },
];

/**
 * 探测单文件的可用打开应用列表 (STUB-09 / ftai_file_open_targets)
 */
export async function listFileOpenTargets(targetPath: string): Promise<FileOpenTarget[]> {
  validateExistingFile(targetPath);
  const isMac = process.platform === "darwin";
  const isWin = process.platform === "win32";

  let defaultAppIcon: string | undefined;
  if (app && typeof app.getFileIcon === "function") {
    try {
      const nativeImg = await app.getFileIcon(targetPath, { size: "normal" });
      if (nativeImg && !nativeImg.isEmpty()) {
        defaultAppIcon = nativeImg.toDataURL();
      }
    } catch {
      // 忽略
    }
  }

  const fileManagerSpec: AppCandidateSpec = {
    id: isWin ? "explorer" : isMac ? "finder" : "fileManager",
    label: isWin ? "File Explorer" : isMac ? "Finder" : "File Manager",
    kind: "fileManager",
    macAppNames: ["Finder.app"],
    winPaths: [path.join(process.env.SystemRoot || "C:\\Windows", "explorer.exe")],
  };
  const fileManagerPath = resolveAppPath(fileManagerSpec);
  const fileManagerIcon = fileManagerPath ? await getApplicationIconDataUrl(fileManagerPath) : undefined;

  const targets: FileOpenTarget[] = [
    {
      id: "default",
      label: "Default Application",
      icon: defaultAppIcon,
      isDefault: true,
    },
    {
      id: fileManagerSpec.id,
      label: fileManagerSpec.label,
      icon: fileManagerIcon,
      isDefault: false,
    },
  ];

  // 对齐 Codex：媒体、文档与压缩包走原生查看/播放应用，不把代码编辑器混进打开列表。
  if (prefersNativeOpenTarget(targetPath)) {
    for (const spec of NATIVE_MEDIA_APP_SPECS) {
      if (!spec.match(targetPath)) continue;
      const appPath = resolveAppPath(spec);
      if (appPath !== null) {
        const icon = await getApplicationIconDataUrl(appPath);
        targets.push({
          id: spec.id,
          label: spec.label,
          icon,
          isDefault: false,
        });
      }
    }
    return targets;
  }

  for (const spec of WORKSPACE_APP_SPECS) {
    if (spec.kind === "editor") {
      const appPath = resolveAppPath(spec);
      const installed = appPath !== null || (process.platform !== "darwin" && process.platform !== "win32");
      if (installed) {
        const icon = appPath ? await getApplicationIconDataUrl(appPath) : undefined;
        targets.push({
          id: spec.id,
          label: spec.label,
          icon,
          isDefault: false,
        });
      }
    }
  }

  return targets;
}

/**
 * 使用指定应用打开单文件 (STUB-09 / ftai_file_open_with)
 */
export async function openFileWithTarget(targetPath: string, targetId: string): Promise<void> {
  validateExistingFile(targetPath);

  if (targetId === "default") {
    const errorMsg = await shell.openPath(targetPath);
    if (errorMsg) throw new IpcError("open_failed", { message: errorMsg });
    return;
  }

  if (targetId === "finder" || targetId === "explorer" || targetId === "fileManager") {
    shell.showItemInFolder(targetPath);
    return;
  }

  const spec =
    NATIVE_MEDIA_APP_SPECS.find((s) => s.id === targetId)
    ?? WORKSPACE_APP_SPECS.find((s) => s.id === targetId);
  if (process.platform === "darwin") {
    try {
      if (spec?.macBundleIds?.[0]) {
        await execFileAsync("open", ["-b", spec.macBundleIds[0], targetPath]);
        return;
      }
      if (spec?.macAppNames?.[0]) {
        await execFileAsync("open", ["-a", spec.macAppNames[0], targetPath]);
        return;
      }
      await execFileAsync("open", ["-a", targetId, targetPath]);
    } catch {
      throw new IpcError("open_failed");
    }
  } else if (process.platform === "win32") {
    const validWinPath = spec?.winPaths?.find((p) => fs.existsSync(p));
    if (validWinPath) {
      try {
        await execFileAsync(validWinPath, [targetPath]);
        return;
      } catch {
        // 回退
      }
    }
    const opened = await shell.openPath(targetPath);
    if (opened) throw new IpcError("open_failed");
  } else {
    const opened = await shell.openPath(targetPath);
    if (opened) throw new IpcError("open_failed");
  }
}

/** 按目标文件的扩展名挑出真正能打开它的候选程序。 */
export function documentAppSpecsForFile(targetPath: string): AppCandidateSpec[] {
  const ext = path.extname(targetPath).toLowerCase().replace(/^\./, "");
  return DOC_APP_SPECS.filter((spec) => spec.documentExtensions?.includes(ext) ?? false);
}

/** 仅供测试：保证新增候选都声明了可处理格式。 */
export const DOC_APP_SPECS_FOR_TEST: readonly AppCandidateSpec[] = DOC_APP_SPECS;

/**
 * 探测文档产物的可用打开程序列表 (STUB-10 / ftai_document_open_targets)
 */
export async function listDocumentOpenTargets(targetPath: string): Promise<WebOpenTarget[]> {
  validateDocumentFile(targetPath);

  // 不列「默认应用」这一项：它既不说明会打开什么，实测也未必对——本机 pptx 的
  // 系统默认处理器是 ChatGPT.app。列表只放能点名道姓的程序，看到什么就是打开什么。
  const targets: WebOpenTarget[] = [];

  // 只列真能打开这种格式的程序：扩展名对不上的直接跳过。
  const specsForFile = documentAppSpecsForFile(targetPath);

  if (process.platform === "darwin") {
    for (const spec of specsForFile) {
      const appPath = resolveMacAppPath(spec);
      if (appPath) {
        const icon = await getApplicationIconDataUrl(appPath);
        targets.push({
          id: spec.id,
          label: spec.label,
          kind: "application",
          icon,
          isDefault: false,
        });
      }
    }
  } else if (process.platform === "win32") {
    for (const spec of specsForFile) {
      const appPath = resolveWinAppPath(spec);
      if (appPath) {
        const icon = await getApplicationIconDataUrl(appPath);
        targets.push({
          id: spec.id,
          label: spec.label,
          kind: "application",
          icon,
          isDefault: false,
        });
      }
    }
  }

  return targets;
}

/**
 * 使用指定程序打开文档产物 (STUB-11 / ftai_document_open_with)
 */
export async function openDocumentWithTarget(targetPath: string, targetId: string): Promise<void> {
  validateDocumentFile(targetPath);

  if (targetId === "default") {
    const errorMsg = await shell.openPath(targetPath);
    if (errorMsg) throw new IpcError("open_failed", { message: errorMsg });
    return;
  }

  const spec = DOC_APP_SPECS.find((s) => s.id === targetId);
  if (process.platform === "darwin") {
    try {
      if (spec?.macBundleIds?.[0]) {
        await execFileAsync("open", ["-b", spec.macBundleIds[0], targetPath]);
        return;
      }
      if (spec?.macAppNames?.[0]) {
        await execFileAsync("open", ["-a", spec.macAppNames[0], targetPath]);
        return;
      }
      await execFileAsync("open", ["-b", targetId, targetPath]);
    } catch {
      throw new IpcError("open_failed");
    }
  } else if (process.platform === "win32") {
    const validWinPath = spec?.winPaths?.find((p) => fs.existsSync(p));
    if (validWinPath) {
      try {
        await execFileAsync(validWinPath, [targetPath]);
        return;
      } catch {
        // 回退
      }
    }
    const opened = await shell.openPath(targetPath);
    if (opened) throw new IpcError("open_failed");
  } else {
    const opened = await shell.openPath(targetPath);
    if (opened) throw new IpcError("open_failed");
  }
}

/**
 * 探测 Web 资源的可用打开浏览器列表 (STUB-12 / ftai_web_open_targets)
 */
/** 去掉尾部分隔符再比路径：LaunchServices 与自己解析出的应用路径可能只差一个斜杠。 */
function sameApplicationPath(left: string | null, right: string | null): boolean {
  if (!left || !right) return false;
  const normalize = (value: string) => value.replace(/[/\\]+$/, "");
  return normalize(left) === normalize(right);
}

/**
 * 系统当前的默认浏览器。图标必须问系统要：早先固定取 Safari 的图标，
 * 而用户的默认浏览器可能根本不是 Safari，那样列表首项就是张对不上的脸。
 * Linux 不支持该查询，拿不到时退回泛指的默认项。
 */
async function resolveDefaultBrowser(): Promise<{ path: string; icon?: string } | null> {
  try {
    const info = await app.getApplicationInfoForProtocol("https://");
    if (!info?.path) return null;
    return {
      path: info.path,
      icon: info.icon && !info.icon.isEmpty() ? info.icon.toDataURL() : undefined,
    };
  } catch {
    return null;
  }
}

export interface InstalledBrowser {
  id: string;
  label: string;
  appPath: string | null;
  icon?: string;
}

/**
 * 组装浏览器候选列表，并决定要不要保留泛指的「默认浏览器」。
 *
 * 默认浏览器已经点名出现在列表里时，再摆一个泛指项就是同一个应用列两遍——
 * 用户看到两个入口，却不知道它们指向同一个程序。只有默认浏览器不在候选表里
 * （冷门浏览器）或查不到（Linux 不支持该查询）时，那个兜底入口才有意义。
 */
export function resolveWebOpenTargetList(
  browsers: readonly InstalledBrowser[],
  defaultBrowser: { path: string; icon?: string } | null,
): WebOpenTarget[] {
  const targets: WebOpenTarget[] = browsers.map((browser) => ({
    id: browser.id,
    label: browser.label,
    kind: "application",
    icon: browser.icon,
    isDefault: sameApplicationPath(browser.appPath, defaultBrowser?.path ?? null),
  }));
  if (targets.some((target) => target.isDefault)) return targets;
  return [
    {
      id: "default",
      label: "Default Browser",
      kind: "application",
      icon: defaultBrowser?.icon,
      isDefault: true,
    },
    ...targets,
  ];
}

export async function listWebOpenTargets(payload: WebResource): Promise<WebOpenTarget[]> {
  validateWebResource(payload);

  const installed: InstalledBrowser[] = [];
  for (const spec of BROWSER_SPECS) {
    const appPath = resolveAppPath(spec);
    // 非 macOS/Windows 拿不到应用路径，只能按「装了」处理，交给系统在打开时兜底
    if (appPath === null && (process.platform === "darwin" || process.platform === "win32")) continue;
    installed.push({
      id: spec.id,
      label: spec.label,
      appPath,
      icon: appPath ? await getApplicationIconDataUrl(appPath) : undefined,
    });
  }

  return resolveWebOpenTargetList(installed, await resolveDefaultBrowser());
}

/**
 * 把本地网站产物解析成内置浏览器可加载的 file URL。
 *
 * 校验口径与 `ftai_web_open_with` 完全一致（绝对路径、文件存在、扩展名是 HTML），
 * 所以拼接 URL 这一步放在主进程而不是前端：既省掉渲染进程处理盘符与转义的活，
 * 也保证不存在或非 HTML 的路径永远进不了浏览器标签。
 */
export function resolveBrowserPreviewUrl(payload: WebResource): string {
  validateWebResource(payload);
  if (payload.kind !== "path") throw new IpcError("unsupported_path_type");
  return pathToFileURL(payload.value).toString();
}

/**
 * 使用指定浏览器打开 Web 资源 (STUB-13 / ftai_web_open_with)
 */
export async function openWebWithTarget(resource: WebResource, targetId: string): Promise<void> {
  validateWebResource(resource);

  if (targetId === "default") {
    if (resource.kind === "url") {
      await shell.openExternal(resource.value);
    } else {
      const errorMsg = await shell.openPath(resource.value);
      if (errorMsg) throw new IpcError("open_failed", { message: errorMsg });
    }
    return;
  }

  if (process.platform === "darwin") {
    try {
      if (targetId.startsWith("com.") || targetId.startsWith("org.") || targetId.startsWith("company.")) {
        await execFileAsync("open", ["-b", targetId, resource.value]);
      } else {
        await execFileAsync("open", ["-a", targetId, resource.value]);
      }
    } catch {
      throw new IpcError("open_failed");
    }
  } else if (process.platform === "win32") {
    const spec = BROWSER_SPECS.find((s) => s.id === targetId);
    const validWinPath = spec?.winPaths?.find((p) => fs.existsSync(p));
    if (validWinPath) {
      try {
        await execFileAsync(validWinPath, [resource.value]);
        return;
      } catch {
        // 回退
      }
    }
    if (resource.kind === "url") {
      await shell.openExternal(resource.value);
    } else {
      await shell.openPath(resource.value);
    }
  } else {
    if (resource.kind === "url") {
      await shell.openExternal(resource.value);
    } else {
      await shell.openPath(resource.value);
    }
  }
}

/**
 * 注册目标程序与外部打开相关 IPC 路由 (STUB-08 ~ STUB-13)
 */
export function registerLauncherIpc(): void {
  // STUB-08
  handle(launcherIpc.workspaceOpenTargets, () => listWorkspaceOpenTargets());

  handle(launcherIpc.workspaceOpen, async (payload) => {
    await openWorkspaceTarget(payload?.path, payload?.targetId);
    return true;
  });

  // STUB-09
  handle(launcherIpc.fileOpenTargets, (payload) => listFileOpenTargets(payload?.path));

  handle(launcherIpc.fileOpenWith, async (payload) => {
    await openFileWithTarget(payload?.path, payload?.targetId);
    return true;
  });

  // STUB-10 & STUB-11
  handle(launcherIpc.documentOpenTargets, (payload) => listDocumentOpenTargets(payload?.path));

  handle(launcherIpc.documentOpenWith, async (payload) => {
    await openDocumentWithTarget(payload?.path, payload?.targetId);
    return true;
  });

  // STUB-12 & STUB-13
  handle(launcherIpc.webOpenTargets, (payload) => listWebOpenTargets(payload));

  handle(launcherIpc.webOpenWith, async (payload) => {
    await openWebWithTarget(payload, payload?.targetId);
    return true;
  });

  handle(launcherIpc.browserPreviewUrl, (payload) => resolveBrowserPreviewUrl(payload));
}
